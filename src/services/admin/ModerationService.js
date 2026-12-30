/**
 * ModerationService (AD-02 Campaign Moderation Queue + AD-08 Content Moderation)
 * -------------------------------------------------------------------------
 * AD-02: review queue for campaigns (pending / flagged / escalated) plus the
 *        approve / reject / flag / escalate actions.
 * AD-08: content moderation tools — hide/remove comments and review reported
 *        content.
 *
 * Every state-changing method writes an AuditLog entry via AuditService.
 */

const Campaign = require('../../models/Campaign');
const CampaignComment = require('../../models/CampaignComment');
const User = require('../../models/User');
const AuditService = require('./AuditService');
const PayoutReadinessService = require('../PayoutReadinessService');
const CampaignUpgradeService = require('../CampaignUpgradeService');
const CampaignUpgrade = require('../../models/CampaignUpgrade');
const CampaignSupportBoost = require('../../models/CampaignSupportBoost');
const CampaignBoostService = require('../CampaignBoostService');
const NotificationDispatcher = require('../NotificationDispatcher');
const { moderationRules } = require('../moderationRules');

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const DECIDED = { approve: 'looked at', reject: 'taken down', flag: 'flagged', escalate: 'passed up' };

/** Tells an owner what staff did to their campaign, and why. */
const tellOwner = (campaign, title, message) =>
  NotificationDispatcher.notify({
    userId: campaign.creator_id,
    type: 'admin_message',
    data: { campaign_id: campaign._id, campaign_title: campaign.title, title, message, action_url: `/campaigns/${campaign._id}` },
  });
const because = (reason) => (reason ? ` Reason: ${String(reason).trim()}` : '');

/** Nobody should be able to give while a campaign is off, so it gets that time back. */
const giveBackTime = (campaign, since) => {
  if (campaign.end_date && since) campaign.end_date = new Date(campaign.end_date.getTime() + Math.max(0, Date.now() - new Date(since).getTime()));
};

class ModerationService {
  // ── AD-02 Campaign moderation queue ──────────────────────────────────

  /**
   * List campaigns in the moderation queue.
   * @param {Object} opts
   * @param {string} [opts.reviewStatus] - pending|flagged|escalated|approved|rejected
   * @param {number} opts.page
   * @param {number} opts.limit
   * @param {string} [opts.sort] - 'oldest'|'newest'|'most_reported'|'highest_risk'
   */
  static async getQueue({ reviewStatus = 'pending', page = 1, limit = 20, sort = 'oldest' }) {
    const skip = (page - 1) * limit;
    const filter = { is_deleted: { $ne: true } };
    if (reviewStatus && reviewStatus !== 'all') {
      filter['moderation.review_status'] = reviewStatus;
    }
    // Drafts aren't on the site, so there is nothing to look over yet.
    filter.status = { $ne: 'draft' };

    const sortMap = {
      oldest: { created_at: 1 },
      newest: { created_at: -1 },
      most_reported: { 'moderation.report_count': -1 },
      highest_risk: { 'moderation.risk_score': -1 },
    };

    const [campaigns, total] = await Promise.all([
      Campaign.find(filter)
        .sort({ ...(sortMap[sort] || sortMap.oldest), _id: 1 })
        .skip(skip)
        .limit(limit)
        .populate('creator_id', 'display_name email verified trust_score')
        .lean(),
      Campaign.countDocuments(filter),
    ]);

    return {
      campaigns,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** Full detail for review (includes creator trust signals). */
  static async getCampaignForReview(campaignId) {
    const campaign = await Campaign.findById(campaignId)
      .populate('creator_id', 'display_name email verified trust_score verification_badges blocked created_at')
      .lean();
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }
    return campaign;
  }

  /**
   * Apply a moderation decision to a campaign.
   * @param {string} campaignId
   * @param {string} decision - 'approve'|'reject'|'flag'|'escalate'
   * @param {Object} ctx - { adminId, notes, reason, req }
   */
  static async moderateCampaign(campaignId, decision, { adminId, notes, reason, req } = {}) {
    const campaign = await Campaign.findById(campaignId);
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const before = {
      review_status: campaign.moderation?.review_status,
      status: campaign.status,
    };

    const now = new Date();
    campaign.moderation = campaign.moderation || {};
    campaign.moderation.reviewed_by = adminId;
    campaign.moderation.reviewed_at = now;
    if (notes) campaign.moderation.review_notes = notes;

    let action;
    let notice;
    const wasDown = campaign.status === 'rejected' || before.review_status === 'rejected';
    if (campaign.status === 'draft') throw refuse(400, 'NOT_LIVE', 'This campaign hasn’t been posted yet, so there’s nothing to decide');
    if (wasDown && decision !== 'approve') throw refuse(409, 'ALREADY_DOWN', 'This campaign has been taken down. Put it back first');
    switch (decision) {
      case 'approve':
        campaign.moderation.review_status = 'approved';
        campaign.moderation.rejection_reason = null;
        campaign.moderation.flag_reason = null;
        campaign.moderation.flagged_at = null;
        // Those reports have been answered. New ones count from here.
        campaign.moderation.report_count = 0;
        if (wasDown) {
          await this._putBack(campaign);
          notice = ['Your campaign is back', campaign.status === 'active' ? `“${campaign.title}” is live again.` : `“${campaign.title}” is back on your dashboard.`];
        }
        action = wasDown ? 'campaign.restored' : 'campaign.approved';
        break;
      case 'reject':
        if (!String(reason || '').trim()) throw refuse(400, 'REASON_REQUIRED', 'Write a reason');
        campaign.moderation.review_status = 'rejected';
        campaign.moderation.rejection_reason = reason;
        campaign.moderation.status_before = campaign.status;
        campaign.moderation.down_since = now;
        campaign.status = 'rejected';
        action = 'campaign.rejected';
        notice = ['Your campaign was taken down', `We took “${campaign.title}” off the site.${because(reason)} Contact support if you think that’s wrong.`];
        break;
      case 'flag':
        campaign.moderation.review_status = 'flagged';
        campaign.moderation.flag_reason = reason || notes || 'Flagged for review';
        campaign.moderation.flagged_at = now;
        action = 'campaign.flagged';
        break;
      case 'escalate':
        campaign.moderation.review_status = 'escalated';
        campaign.moderation.flag_reason = reason || notes || 'Escalated for senior review';
        action = 'campaign.escalated';
        break;
      default: {
        const err = new Error(`Unknown moderation decision: ${decision}`);
        err.statusCode = 400;
        err.code = 'INVALID_DECISION';
        throw err;
      }
    }

    await campaign.save();

    await AuditService.record({
      adminId,
      action,
      entityType: 'Campaign',
      entityId: campaign._id,
      description: `Campaign “${campaign.title}” ${wasDown ? 'put back' : DECIDED[decision]}`,
      changes: { before, after: { review_status: campaign.moderation.review_status, status: campaign.status } },
      metadata: { reason, notes },
      req,
    });
    if (notice) await tellOwner(campaign, ...notice);

    return campaign.toObject();
  }

  /** As it was before it was taken down, with the time it lost. */
  static async _putBack(campaign) {
    const m = campaign.moderation;
    const was = m.status_before || (campaign.published_at || campaign.start_date ? 'active' : 'draft');
    campaign.status = was;
    if (was === 'active') {
      giveBackTime(campaign, m.down_since || m.flagged_at);
      const owner = await User.findById(campaign.creator_id).select('blocked deleted_at').lean();
      // Nobody could receive the money, or it has simply run out of time.
      if (!owner || owner.blocked || owner.deleted_at) {
        campaign.status = 'paused';
        campaign.paused_at = new Date();
      } else if (campaign.end_date && campaign.end_date <= new Date()) {
        campaign.status = 'completed';
        campaign.completed_at = campaign.completed_at || campaign.end_date;
      }
    }
    m.status_before = null;
    m.down_since = null;
  }

  /**
   * Pause or resume a campaign for trust & safety reasons (separate from the
   * review verdict — controls public visibility immediately).
   * @param {string} campaignId
   * @param {boolean} pause - true to pause, false to resume
   */
  static async setCampaignPaused(campaignId, pause, { adminId, reason, req } = {}) {
    const campaign = await Campaign.findById(campaignId);
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }
    const before = { status: campaign.status };
    campaign.moderation = campaign.moderation || {};
    if (pause) {
      if (campaign.status !== 'active') throw refuse(409, 'NOT_LIVE', 'Only a live campaign can be paused');
      campaign.status = 'paused';
      campaign.paused_at = new Date();
      campaign.moderation.paused_by_staff = true;
      campaign.moderation.pause_reason = reason || null;
    } else {
      if (campaign.status !== 'paused') throw refuse(409, 'NOT_PAUSED', 'Only a paused campaign can be started again');
      const owner = await User.findById(campaign.creator_id).select('blocked deleted_at').lean();
      if (!owner || owner.blocked || owner.deleted_at) {
        throw refuse(409, 'OWNER_NOT_ACTIVE', 'Its owner’s account is blocked or deleted, so nobody could receive the money');
      }
      giveBackTime(campaign, campaign.paused_at);
      if (campaign.end_date && campaign.end_date <= new Date()) throw refuse(409, 'CAMPAIGN_ENDED', 'This campaign has reached its end date, so it can’t start again');
      campaign.status = 'active';
      campaign.paused_at = undefined;
      campaign.moderation.paused_by_staff = false;
      campaign.moderation.pause_reason = null;
    }
    await campaign.save();

    await AuditService.record({
      adminId,
      action: pause ? 'campaign.paused' : 'campaign.resumed',
      entityType: 'Campaign',
      entityId: campaign._id,
      description: `Campaign “${campaign.title}” ${pause ? 'paused' : 'started again'}`,
      changes: { before, after: { status: campaign.status } },
      metadata: { reason },
      req,
    });
    await (pause
      ? tellOwner(campaign, 'Your campaign was paused', `Our team paused “${campaign.title}”.${because(reason)} Nobody can give to it until we start it again.`)
      : tellOwner(campaign, 'Your campaign is live again', `We started “${campaign.title}” again, and gave back the time it was paused.`));
    return campaign.toObject();
  }

  /**
   * Context an admin needs BEFORE upgrading a campaign to a Share Campaign.
   *
   * Deliberately includes the OWNER's payout readiness, because an admin may
   * not upgrade a campaign whose owner has nowhere to be paid — see
   * upgradeCampaign below. Returns only a credential-free summary of the
   * payment method.
   */
  static async getCampaignUpgradeContext(campaignId) {
    const campaign = await Campaign.findById(campaignId).populate(
      'creator_id',
      'display_name email created_at blocked verification_badges trust_score'
    );
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const owner = campaign.creator_id;
    const ownerId = owner?._id || campaign.creator_id;

    const [readiness, upgrades] = await Promise.all([
      PayoutReadinessService.getReadiness(ownerId),
      CampaignUpgradeService.listUpgrades({ campaignId: campaign._id }, { limit: 10 }),
    ]);

    const ineligibility = CampaignUpgradeService.getIneligibilityReasons(campaign);

    return {
      campaign: {
        id: String(campaign._id),
        campaign_id: campaign.campaign_id,
        title: campaign.title,
        status: campaign.status,
        campaign_type: campaign.campaign_type,
        original_campaign_type: campaign.upgrade_meta?.original_campaign_type || null,
        created_at: campaign.created_at,
        review_status: campaign.moderation?.review_status || null,
      },
      owner: owner
        ? {
            id: String(ownerId),
            display_name: owner.display_name,
            email: owner.email,
            created_at: owner.created_at,
            blocked: !!owner.blocked,
            identity_verified: !!owner.verification_badges?.identity_verified,
            trust_score: owner.trust_score ?? null,
          }
        : null,
      payout_readiness: {
        ready: readiness.ready,
        level: readiness.level,
        method: readiness.method,
        reason: readiness.reason,
      },
      risk: {
        risk_score: campaign.moderation?.risk_score ?? null,
        report_count: campaign.moderation?.report_count ?? 0,
      },
      // Everything blocking the action, so the UI can disable with a reason
      // rather than letting the admin discover it on submit.
      //
      // The owner's payout method is NOT a blocker here. An admin upgrade lands
      // with paid sharing off, so nothing can be owed to anyone — the payout
      // requirement is enforced later, when paid sharing is actually switched
      // on (ShareConfigService.enablePaidSharing). It is surfaced as a warning
      // so the admin knows the owner still has a step to complete.
      blockers: ineligibility,
      warnings: readiness.ready
        ? []
        : [
            {
              code: 'OWNER_PAYOUT_NOT_READY',
              message:
                'The owner has no payout method yet. The upgrade will go through, but rewards stay off until they add one.',
            },
          ],
      can_upgrade: ineligibility.length === 0,
      upgrade_history: upgrades.items,
    };
  }

  /**
   * AD-02: the Free → Share upgrade audit trail across all campaigns.
   *
   * Every upgrade — creator, sponsor or admin initiated — leaves a
   * CampaignUpgrade record, so this is the single place to answer "who upgraded
   * what, when, and on whose authority". Sponsored requests still awaiting an
   * owner's decision show up here too, which is how an admin spots a creator
   * sitting on a request.
   */
  static async listCampaignUpgrades({ status, initiatorType, page = 1, limit = 25 } = {}) {
    const { items, total } = await CampaignUpgradeService.listUpgrades(
      { status, initiatorType },
      { page, limit }
    );

    // Hydrate the actors so the table can show names rather than ObjectIds.
    const populated = await CampaignUpgrade.populate(items, [
      { path: 'owner_id', select: 'display_name email' },
      { path: 'initiated_by', select: 'display_name email' },
    ]);

    return {
      upgrades: populated,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /**
   * AD-02: admin upgrades a Free Campaign to a Share Campaign on the owner's
   * behalf.
   *
   * Two things this deliberately does NOT do:
   *   1. It does not override the payout-method requirement. There is no
   *      override permission. Upgrading a campaign whose owner cannot pay
   *      sharers would create the exact broken state this feature exists to
   *      prevent, with HonestNeed's own fingerprints on it.
   *   2. It does not activate paid sharing. Only the owner can accept the
   *      obligation to pay sharers directly, so the campaign lands as a Share
   *      Campaign with paid sharing OFF, and the owner's notification invites
   *      them to review and activate.
   */
  static async upgradeCampaign(campaignId, { adminId, shareConfig, adminNote, idempotencyKey, req } = {}) {
    if (!adminNote || String(adminNote).trim().length < 10) {
      const err = new Error('An admin note of at least 10 characters is required for this action.');
      err.statusCode = 400;
      err.code = 'ADMIN_NOTE_REQUIRED';
      throw err;
    }

    const campaign = await Campaign.findById(campaignId);
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const before = {
      campaign_type: campaign.campaign_type,
      share_config: campaign.share_config || null,
    };

    const result = await CampaignUpgradeService.requestUpgrade({
      campaignId: campaign._id,
      actorId: adminId,
      initiatorType: 'admin',
      shareConfig: shareConfig || {},
      adminNote,
      idempotencyKey,
    });

    await AuditService.record({
      adminId,
      action: 'campaign.upgrade.admin',
      entityType: 'Campaign',
      entityId: campaign._id,
      description: `Campaign "${campaign.title}" upgraded to a Share Campaign by admin`,
      changes: {
        before,
        after: {
          campaign_type: result.campaign?.campaign_type,
          share_config: result.campaign?.share_config || null,
        },
      },
      metadata: {
        admin_note: adminNote,
        upgrade_id: String(result.upgrade?._id),
        already_upgraded: !!result.already_upgraded,
      },
      req,
    });

    return {
      campaign: result.campaign?.toObject ? result.campaign.toObject() : result.campaign,
      upgrade_id: String(result.upgrade?._id),
      already_upgraded: !!result.already_upgraded,
    };
  }

  /**
   * Community (peer) boosts recorded against a campaign.
   *
   * ⚠️ These are CampaignSupportBoost records — free peer boosts — not the
   * creator's paid Stripe boost (CampaignBoost). Admins use this to inspect a
   * campaign whose ranking looks inflated.
   */
  static async listCampaignSupportBoosts(campaignId, { page = 1, limit = 50 } = {}) {
    const campaign = await Campaign.findById(campaignId).select('campaign_id title community_boost_score community_boost_count');
    if (!campaign) {
      const err = new Error('Campaign not found');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const skip = (page - 1) * limit;
    const [boosts, total] = await Promise.all([
      CampaignSupportBoost.find({ campaign_id: campaignId })
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('booster_id', 'display_name email created_at verification_badges')
        .lean(),
      CampaignSupportBoost.countDocuments({ campaign_id: campaignId }),
    ]);

    return {
      campaign: {
        id: String(campaign._id),
        campaign_id: campaign.campaign_id,
        title: campaign.title,
        community_boost_score: campaign.community_boost_score || 0,
        community_boost_count: campaign.community_boost_count || 0,
      },
      boosts,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /**
   * Strike a fraudulent community boost.
   *
   * Revoking removes the boost's ranking contribution and recomputes the
   * campaign's score immediately, so a farmed campaign stops benefiting the
   * moment an admin acts rather than at the next nightly decay run. The action
   * is audited like any other privileged change.
   */
  static async revokeSupportBoost(boostId, { adminId, reason, req } = {}) {
    if (!reason || String(reason).trim().length < 5) {
      const err = new Error('A reason is required when revoking a boost.');
      err.statusCode = 400;
      err.code = 'REVOKE_REASON_REQUIRED';
      throw err;
    }

    const result = await CampaignBoostService.revokeBoost(boostId, {
      reason: String(reason).trim(),
      adminId,
    });

    await AuditService.record({
      adminId,
      action: 'campaign.support_boost.revoked',
      entityType: 'Campaign',
      entityId: result.boost.campaign_id,
      description: 'Community boost revoked as fraudulent',
      changes: {
        before: { counts_toward_score: true },
        after: { counts_toward_score: false },
      },
      metadata: {
        boost_id: String(result.boost._id),
        booster_id: String(result.boost.booster_id),
        reason: String(reason).trim(),
        recomputed_score: result.score,
        distinct_boosters: result.distinct_boosters,
      },
      req,
    });

    return result;
  }

  // ── AD-08 Content moderation ──────────────────────────────────────────

  /**
   * List reported / flagged comments for review.
   */
  static async getFlaggedComments({ page = 1, limit = 20, status } = {}) {
    const skip = (page - 1) * limit;
    const filter = { is_deleted: false };
    if (status) {
      filter.status = status;
    } else {
      // Default: anything flagged or with reports.
      filter.$or = [{ status: 'flagged' }, { report_count: { $gt: 0 } }];
    }

    const [comments, total] = await Promise.all([
      CampaignComment.find(filter)
        .sort({ report_count: -1, created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user_id', 'display_name email')
        .populate('campaign_id', 'title campaign_id')
        .lean(),
      CampaignComment.countDocuments(filter),
    ]);

    return {
      comments,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /**
   * Moderate a comment: hide, unhide, or remove (soft delete).
   * @param {string} commentId
   * @param {string} action - 'hide'|'unhide'|'remove'
   */
  static async moderateComment(commentId, action, { adminId, reason, req } = {}) {
    const comment = await CampaignComment.findById(commentId);
    if (!comment) {
      const err = new Error('Comment not found');
      err.statusCode = 404;
      err.code = 'COMMENT_NOT_FOUND';
      throw err;
    }
    if (comment.is_deleted) throw refuse(409, 'ALREADY_REMOVED', 'This comment has already been removed');
    const before = { status: comment.status, is_deleted: comment.is_deleted };
    // Whatever is decided, those reports have been answered. New ones count from here.
    comment.report_count = 0;

    let auditAction;
    switch (action) {
      case 'hide':
        comment.status = 'hidden';
        auditAction = 'comment.hidden';
        break;
      case 'unhide':
        comment.status = 'visible';
        auditAction = 'comment.unhidden';
        break;
      case 'remove':
        comment.is_deleted = true;
        comment.deleted_at = new Date();
        comment.status = 'hidden';
        auditAction = 'comment.removed';
        break;
      default: {
        const err = new Error(`Unknown comment action: ${action}`);
        err.statusCode = 400;
        err.code = 'INVALID_ACTION';
        throw err;
      }
    }

    await comment.save();

    await AuditService.record({
      adminId,
      action: auditAction,
      entityType: 'Comment',
      entityId: comment._id,
      description: { hide: 'Comment hidden', unhide: 'Comment kept', remove: 'Comment removed' }[action],
      changes: { before, after: { status: comment.status, is_deleted: comment.is_deleted } },
      metadata: { reason },
      req,
    });

    return comment.toObject();
  }

  /**
   * Increment a campaign's report counter and auto-flag once it crosses a
   * threshold. Intended to be called from the public report endpoint, but
   * exposed here so the admin layer owns the flagging policy.
   */
  static async registerCampaignReport(campaignId) {
    const { campaign_report_flag_threshold: limit } = await moderationRules();
    const campaign = await Campaign.findByIdAndUpdate(campaignId, { $inc: { 'moderation.report_count': 1 } }, { new: true }).select('moderation');
    const count = campaign?.moderation?.report_count || 0;
    if (count >= limit) {
      await Campaign.updateOne(
        { _id: campaignId, 'moderation.review_status': { $in: ['pending', 'approved'] } },
        { $set: { 'moderation.review_status': 'flagged', 'moderation.flag_reason': `${count} people reported it`, 'moderation.flagged_at': new Date() } }
      );
    }
    return count;
  }
}

module.exports = ModerationService;
