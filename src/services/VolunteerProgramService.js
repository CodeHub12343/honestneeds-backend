/**
 * VolunteerProgramService (VO-03, VO-04, VO-05, VO-06, VO-07)
 *
 * Hour logging + verification, volunteer XP/level + badge awarding,
 * leaderboards, proof-of-kindness verification, and reference letters.
 *
 * Verified hours are the single source of truth for VolunteerProfile.total_hours,
 * volunteer XP, and leaderboards — pending/rejected logs never count. Awarding
 * volunteer XP also best-effort grants platform-wide gamification XP.
 */

const VolunteerProfile = require('../models/VolunteerProfile');
const VolunteerHourLog = require('../models/VolunteerHourLog');
const VolunteerReferenceLetter = require('../models/VolunteerReferenceLetter');
const VolunteerOpportunity = require('../models/VolunteerOpportunity');
const BusinessProfile = require('../models/BusinessProfile');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const { findCampaignByAnyId } = require('../utils/resolveCampaign');
const GamificationService = require('./GamificationService');
const NotificationDispatcher = require('./NotificationDispatcher');
const {
  VOLUNTEER_XP,
  VOLUNTEER_BADGES,
  getVolunteerLevelForXp,
  getVolunteerLevelProgress,
} = require('../config/volunteerProgram');
const winstonLogger = require('../utils/winstonLogger');

class VolunteerProgramError extends Error {
  constructor(message, statusCode = 400, code = 'VOLUNTEER_ERROR') {
    super(message);
    this.name = 'VolunteerProgramError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

class VolunteerProgramService {
  /**
   * Resolve the caller's volunteer profile or throw.
   * @private
   */
  static async _requireProfile(userId) {
    const profile = await VolunteerProfile.findByUserId(userId);
    if (!profile) {
      throw new VolunteerProgramError('Volunteer profile required', 403, 'NO_VOLUNTEER_PROFILE');
    }
    return profile;
  }

  // ──────────────────────────────────────────────────────────────
  // VO-03: Hour logging
  // ──────────────────────────────────────────────────────────────

  /**
   * Volunteer logs hours (pending verification).
   * @param {string} userId
   * @param {Object} data - { hours, activity_date, description, campaign_id,
   *   opportunity_id, proof_attachments }
   */
  static async logHours(userId, data = {}) {
    const profile = await this._requireProfile(userId);

    let source = 'independent';
    let businessId = null;

    const ours = 'You can’t add hours to something you run yourself';
    let ownerId = null;
    let title = null;
    let campaignId = null;
    if (data.campaign_id) {
      const campaign = await findCampaignByAnyId(data.campaign_id, { select: '_id creator_id title status is_deleted', lean: true });
      if (!campaign || campaign.is_deleted || campaign.status === 'draft') throw new VolunteerProgramError('We couldn’t find that campaign', 404, 'CAMPAIGN_NOT_FOUND');
      if (String(campaign.creator_id) === String(userId)) throw new VolunteerProgramError(ours, 400, 'OWN_CAMPAIGN');
      ownerId = campaign.creator_id;
      title = campaign.title;
      campaignId = campaign._id;
      source = 'campaign';
    } else if (data.opportunity_id) {
      const opportunity = await VolunteerOpportunity.findById(data.opportunity_id).select('_id business_id posted_by title');
      if (!opportunity) throw new VolunteerProgramError('We couldn’t find that job', 404, 'OPPORTUNITY_NOT_FOUND');
      if (String(opportunity.posted_by) === String(userId)) throw new VolunteerProgramError(ours, 400, 'OWN_OPPORTUNITY');
      source = 'opportunity';
      businessId = opportunity.business_id;
      ownerId = opportunity.posted_by;
      title = opportunity.title;
    } else {
      // Somebody has to be able to confirm the time, or it would wait forever.
      throw new VolunteerProgramError('Choose the campaign or job you helped, so they can confirm your hours', 400, 'MISSING_SCOPE');
    }

    const activityDate = new Date(data.activity_date);
    if (Number.isNaN(activityDate.getTime())) {
      throw new VolunteerProgramError('Invalid activity date', 400, 'INVALID_DATE');
    }
    // The day is sent as a date, which starts earlier in some parts of the world.
    if (activityDate > new Date(Date.now() + 14 * 60 * 60 * 1000)) {
      throw new VolunteerProgramError('Activity date cannot be in the future', 400, 'INVALID_DATE');
    }

    const proofAttachments = Array.isArray(data.proof_attachments)
      ? data.proof_attachments.filter((p) => /^https?:\/\//i.test(p?.url || '')).slice(0, 10).map((p) => ({
          url: p.url,
          type: p.type || 'image',
          caption: p.caption || '',
        }))
      : [];

    const log = await VolunteerHourLog.create({
      volunteer_id: userId,
      volunteer_profile_id: profile._id,
      source,
      campaign_id: campaignId,
      opportunity_id: campaignId ? null : data.opportunity_id,
      business_id: businessId,
      hours: data.hours,
      activity_date: activityDate,
      description: data.description || '',
      proof_attachments: proofAttachments,
      status: 'pending',
    });
    this._tellOwner(log, ownerId, title);

    winstonLogger.info('⏱️ Volunteer hours logged', {
      volunteerId: userId.toString(),
      logId: log._id.toString(),
      hours: data.hours,
      source,
    });

    return log.toObject();
  }

  /**
   * List the caller's own hour logs.
   */
  /** Someone's hours are waiting for the person they helped. */
  static _tellOwner(log, ownerId, title) {
    if (!ownerId) return;
    this._name(log.volunteer_id, 'A volunteer')
      .then((actor_name) =>
        NotificationDispatcher.notify({
          userId: ownerId,
          type: 'volunteer_hours_submitted',
          data: { actor_name, hours: log.hours, campaign_title: title, campaign_id: log.campaign_id || undefined, opportunity_id: log.opportunity_id || undefined },
        })
      )
      .catch(() => {});
  }

  static async _name(userId, fallback) {
    const user = await User.findById(userId).select('display_name username').lean();
    return user?.display_name || user?.username || fallback;
  }

  /** Work someone finished before they had a volunteer profile still counts once they make one. */
  static async creditPast(profile) {
    const VolunteerOffer = require('../models/VolunteerOffer');
    const VolunteerApplication = require('../models/VolunteerApplication');
    const who = { volunteer_id: profile.user_id, status: 'completed' };
    if (await VolunteerHourLog.exists({ volunteer_id: profile.user_id })) return;
    const [offers, jobs] = await Promise.all([
      VolunteerOffer.find({ ...who, actual_hours_completed: { $gte: 0.25 } }).lean(),
      VolunteerApplication.find({ ...who, hours_logged: { $gte: 0.25 } }).populate('opportunity_id', 'posted_by').lean(),
    ]);
    const done = { volunteer_id: profile.user_id, volunteer_profile_id: profile._id, whole_job: true, status: 'verified', verified_at: new Date() };
    const logs = [
      ...offers.map((o) => ({
        ...done,
        source: 'campaign',
        campaign_id: o.campaign_id,
        hours: Math.min(300, o.actual_hours_completed),
        activity_date: o.completed_at || o.updated_at,
        description: o.title,
        verified_by: o.creator_id,
        verifier_role: 'creator',
      })),
      ...jobs.map((j) => ({
        ...done,
        source: 'opportunity',
        opportunity_id: j.opportunity_id?._id,
        business_id: j.business_id,
        hours: Math.min(300, j.hours_logged),
        activity_date: j.status_changed_at || j.updated_at,
        verified_by: j.opportunity_id?.posted_by,
        verifier_role: 'business',
      })),
    ];
    if (!logs.length) return;
    await VolunteerHourLog.insertMany(logs);
    const hours = logs.reduce((n, l) => n + l.hours, 0);
    await this.credit(profile._id, { hours, xp: Math.round(hours * VOLUNTEER_XP.per_verified_hour) });
  }

  /**
   * Add hours, points and counts to a volunteer in one database step, then
   * work out their level and badges. Two approvals at once both count.
   */
  static async credit(profileId, { hours = 0, xp = 0, inc = {} }) {
    const profile = await VolunteerProfile.findByIdAndUpdate(profileId, { $inc: { total_hours: hours, xp, ...inc } }, { new: true });
    if (!profile) return null;
    const level = getVolunteerLevelForXp(profile.xp || 0).level;
    profile.level = level;
    const badges = this.evaluateBadges(profile);
    await VolunteerProfile.updateOne({ _id: profileId }, { $set: { level }, ...(badges.length ? { $addToSet: { badges: { $each: badges } } } : {}) });
    return profile;
  }

  static async listMyHourLogs(userId, { page = 1, limit = 20, status } = {}) {
    const skip = (page - 1) * limit;
    const query = { volunteer_id: userId };
    if (status) query.status = status;

    const [logs, total] = await Promise.all([
      VolunteerHourLog.find(query)
        .sort({ activity_date: -1, created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('campaign_id', 'title')
        .populate('opportunity_id', 'title')
        .lean(),
      VolunteerHourLog.countDocuments(query),
    ]);
    return { logs, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Volunteer cancels a pending log.
   */
  static async cancelHourLog(userId, logId) {
    const log = await VolunteerHourLog.findById(logId);
    if (!log || log.volunteer_id.toString() !== userId.toString()) {
      throw new VolunteerProgramError('Hour log not found', 404, 'LOG_NOT_FOUND');
    }
    const gone = await VolunteerHourLog.findOneAndUpdate({ _id: logId, status: 'pending' }, { $set: { status: 'cancelled' } }, { new: true }).lean();
    if (!gone) throw new VolunteerProgramError('These hours have already been checked', 409, 'INVALID_STATE');
    return gone;
  }

  /**
   * List pending hour logs the caller is authorized to verify, scoped to a
   * campaign they own or an opportunity their business posted.
   * @param {string} userId
   * @param {Object} opts - { campaign_id, opportunity_id, status, page, limit }
   */
  static async listLogsForVerification(userId, opts = {}) {
    const { campaign_id, opportunity_id, status = 'pending', page = 1, limit = 20 } = opts;
    const query = { status };

    if (campaign_id) {
      const campaign = await Campaign.findById(campaign_id).select('creator_id');
      if (!campaign) throw new VolunteerProgramError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
      if (campaign.creator_id.toString() !== userId.toString()) {
        throw new VolunteerProgramError('Not your campaign', 403, 'FORBIDDEN');
      }
      query.campaign_id = campaign_id;
    } else if (opportunity_id) {
      const opportunity = await VolunteerOpportunity.findById(opportunity_id).select('business_id');
      if (!opportunity) throw new VolunteerProgramError('Opportunity not found', 404, 'OPPORTUNITY_NOT_FOUND');
      const business = await BusinessProfile.findOne({ user_id: userId, deleted_at: null }).select('_id');
      if (!business || business._id.toString() !== opportunity.business_id.toString()) {
        throw new VolunteerProgramError('Not your opportunity', 403, 'FORBIDDEN');
      }
      query.opportunity_id = opportunity_id;
    } else {
      throw new VolunteerProgramError('campaign_id or opportunity_id is required', 400, 'MISSING_SCOPE');
    }

    const skip = (page - 1) * limit;
    const [logs, total] = await Promise.all([
      VolunteerHourLog.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('volunteer_id', 'display_name username avatar_url')
        .lean(),
      VolunteerHourLog.countDocuments(query),
    ]);
    return { logs, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Authorize the caller to verify a given log and return their verifier role.
   * @private
   * @returns {Promise<'creator'|'business'|'admin'>}
   */
  static async _authorizeVerifier(userId, log, isAdmin = false) {
    if (String(log.volunteer_id) === String(userId)) {
      throw new VolunteerProgramError('Someone else has to check your own hours', 403, 'OWN_HOURS');
    }
    if (isAdmin) return 'admin';

    if (log.campaign_id) {
      const campaign = await Campaign.findById(log.campaign_id).select('creator_id');
      if (campaign && campaign.creator_id.toString() === userId.toString()) return 'creator';
    }
    if (log.opportunity_id) {
      const business = await BusinessProfile.findOne({ user_id: userId, deleted_at: null }).select('_id');
      if (business && log.business_id && business._id.toString() === log.business_id.toString()) {
        return 'business';
      }
    }
    throw new VolunteerProgramError('Not authorized to verify this log', 403, 'FORBIDDEN');
  }

  // ──────────────────────────────────────────────────────────────
  // VO-03 + VO-06: Verification (counts hours, awards XP, proof of kindness)
  // ──────────────────────────────────────────────────────────────

  /**
   * Verify or reject a pending hour log.
   * @param {string} userId - the verifier
   * @param {string} logId
   * @param {Object} opts - { decision: 'verify'|'reject', proof_of_kindness, note, isAdmin }
   */
  static async verifyHourLog(userId, logId, opts = {}) {
    const { decision, proof_of_kindness = false, note = null, isAdmin = false } = opts;

    const log = await VolunteerHourLog.findById(logId);
    if (!log) throw new VolunteerProgramError('Hour log not found', 404, 'LOG_NOT_FOUND');
    if (log.status !== 'pending') {
      throw new VolunteerProgramError('These hours have already been checked', 409, 'ALREADY_REVIEWED');
    }

    const role = await this._authorizeVerifier(userId, log, isAdmin);

    if (!['verify', 'reject'].includes(decision)) {
      throw new VolunteerProgramError('Invalid decision', 400, 'INVALID_DECISION');
    }
    const approved = decision === 'verify';
    const isProofOfKindness = approved && !!proof_of_kindness && log.proof_attachments.length > 0;

    // Claimed in one step, so pressing Approve twice can't count twice.
    const done = await VolunteerHourLog.findOneAndUpdate(
      { _id: logId, status: 'pending' },
      {
        $set: {
          status: approved ? 'verified' : 'rejected',
          verified_by: userId,
          verified_at: new Date(),
          verifier_role: role,
          decision_note: note ? String(note).slice(0, 1000) : null,
          proof_of_kindness: isProofOfKindness,
        },
      },
      { new: true }
    ).lean();
    if (!done) throw new VolunteerProgramError('These hours have already been checked', 409, 'ALREADY_REVIEWED');

    const place = done.campaign_id
      ? await Campaign.findById(done.campaign_id).select('title').lean()
      : done.opportunity_id && (await VolunteerOpportunity.findById(done.opportunity_id).select('title').lean());
    NotificationDispatcher.notify({
      userId: done.volunteer_id,
      type: approved ? 'volunteer_hours_verified' : 'volunteer_hours_rejected',
      data: { hours: done.hours, campaign_title: place?.title, reason: approved ? undefined : done.decision_note || undefined },
    });
    if (!approved) return { log: done };

    const profile = await this.credit(done.volunteer_profile_id, {
      hours: done.hours,
      xp: Math.round(done.hours * VOLUNTEER_XP.per_verified_hour) + (isProofOfKindness ? VOLUNTEER_XP.proof_of_kindness_verified : 0),
      inc: isProofOfKindness ? { proof_of_kindness_count: 1 } : {},
    });
    if (!profile) return { log: done };

    GamificationService.awardForAction(log.volunteer_id, 'volunteer', { hours: log.hours }).catch(() => {});

    winstonLogger.info('✅ Volunteer hours verified', {
      logId: log._id.toString(),
      volunteerId: log.volunteer_id.toString(),
      hours: log.hours,
      proofOfKindness: isProofOfKindness,
      verifierRole: role,
    });

    return {
      log: done,
      volunteer: {
        total_hours: profile.total_hours,
        xp: profile.xp,
        level: profile.level,
        proof_of_kindness_count: profile.proof_of_kindness_count,
        badges: profile.badges,
      },
    };
  }

  // ──────────────────────────────────────────────────────────────
  // VO-04: XP / level / badges
  // ──────────────────────────────────────────────────────────────

  /**
   * Add volunteer XP to a profile doc in memory and recompute level.
   * @private
   */
  /**
   * Evaluate and grant all stat-derived volunteer badges. Mutates `profile` in
   * memory (no save here).
   * @param {Object} profile - VolunteerProfile document
   * @returns {string[]} newly granted badge codes
   */
  static evaluateBadges(profile) {
    const granted = [];
    const tryGrant = (code, condition) => {
      if (condition && profile.grantBadge(code)) granted.push(code);
    };

    tryGrant(VOLUNTEER_BADGES.first_hour.code, profile.total_hours >= 1);
    tryGrant(VOLUNTEER_BADGES.milestone_10_hours.code, profile.total_hours >= 10);
    tryGrant(VOLUNTEER_BADGES.milestone_50_hours.code, profile.total_hours >= 50);
    tryGrant(VOLUNTEER_BADGES.milestone_100_hours.code, profile.total_hours >= 100);
    tryGrant(VOLUNTEER_BADGES.proof_of_kindness.code, (profile.proof_of_kindness_count || 0) >= 1);
    tryGrant(VOLUNTEER_BADGES.kindness_champion.code, (profile.proof_of_kindness_count || 0) >= 10);
    tryGrant(VOLUNTEER_BADGES.top_rated.code, profile.rating >= 4.5 && profile.review_count >= 5);
    tryGrant(VOLUNTEER_BADGES.consistent_volunteer.code, (profile.total_assignments || 0) >= 5);
    tryGrant(VOLUNTEER_BADGES.hope_responder.code, !!(profile.hope_responder && profile.hope_responder.verified));
    tryGrant(VOLUNTEER_BADGES.community_champion.code, (profile.level || 1) >= 5);

    return granted;
  }

  /**
   * Read-only volunteer XP/level/badge snapshot for a profile.
   * @param {string} userId
   */
  static async getProgress(userId) {
    const profile = await this._requireProfile(userId);
    return {
      ...getVolunteerLevelProgress(profile.xp || 0),
      total_hours: profile.total_hours,
      total_assignments: profile.total_assignments,
      proof_of_kindness_count: profile.proof_of_kindness_count,
      rating: profile.rating,
      badges: (profile.badges || []).map((code) => VOLUNTEER_BADGES[code] || { code }),
    };
  }

  // ──────────────────────────────────────────────────────────────
  // VO-05: Leaderboards
  // ──────────────────────────────────────────────────────────────

  /**
   * Volunteer leaderboard.
   * @param {Object} opts - { metric: 'hours'|'xp', type, limit }
   */
  static async getLeaderboard(opts = {}) {
    const { metric = 'hours', type, limit = 20 } = opts;
    const rows = metric === 'xp'
      ? await VolunteerProfile.leaderboardByXp({ type, limit })
      : await VolunteerProfile.leaderboardByHours({ type, limit });

    return rows.map((p, i) => ({
      rank: i + 1,
      volunteer_id: p._id,
      user_id: p.user_id?._id || p.user_id,
      display_name: p.user_id?.display_name || null,
      username: p.user_id?.username || null,
      avatar_url: p.user_id?.avatar_url || p.user_id?.profile_picture || null,
      city: p.user_id?.location?.city || null,
      total_hours: p.total_hours,
      xp: p.xp,
      level: p.level,
      rating: p.rating,
      proof_of_kindness_count: p.proof_of_kindness_count,
      badges: p.badges,
    }));
  }

  // ──────────────────────────────────────────────────────────────
  // VO-07: Reference letters
  // ──────────────────────────────────────────────────────────────

  /**
   * Volunteer requests a reference letter from a referrer (creator/business).
   * @param {string} userId - the volunteer
   * @param {Object} data - { referrer_id, campaign_id, business_id, message }
   */
  static _tell(userId, actorId, type, extra = {}) {
    this._name(actorId, 'Someone')
      .then((actor_name) => NotificationDispatcher.notify({ userId, type, data: { actor_name, ...extra } }))
      .catch(() => {});
  }

  static async requestReference(userId, data = {}) {
    const profile = await this._requireProfile(userId);

    const referrer = await User.findById(data.referrer_id).select('_id role display_name deleted_at');
    if (!referrer || referrer.deleted_at) {
      throw new VolunteerProgramError('We couldn’t find that person', 404, 'REFERRER_NOT_FOUND');
    }
    if (referrer._id.toString() === userId.toString()) {
      throw new VolunteerProgramError('You cannot request a reference from yourself', 400, 'SELF_REFERENCE');
    }

    // Infer the referrer role from context.
    let referrerRole = 'creator';
    if (data.business_id) referrerRole = 'business';

    const existing = await VolunteerReferenceLetter.findOne({
      volunteer_id: userId,
      referrer_id: data.referrer_id,
      status: 'requested',
    });
    if (existing) {
      throw new VolunteerProgramError('You’ve already asked them. They haven’t answered yet.', 409, 'DUPLICATE_REQUEST');
    }

    const letter = await VolunteerReferenceLetter.create({
      volunteer_id: userId,
      volunteer_profile_id: profile._id,
      referrer_id: data.referrer_id,
      referrer_role: referrerRole,
      referrer_name: referrer.display_name || '',
      business_id: data.business_id || null,
      campaign_id: data.campaign_id || null,
      request_message: data.message || '',
      status: 'requested',
    });
    this._tell(data.referrer_id, userId, 'volunteer_reference_requested');

    return letter.toObject();
  }

  /**
   * Referrer issues a reference letter (in response to a request, or directly).
   * @param {string} userId - the referrer
   * @param {Object} data - { letter_id, volunteer_id, body, relationship,
   *   referrer_title, business_id, campaign_id, isAdmin }
   */
  static async issueReference(userId, data = {}) {
    // A letter always answers a request, so nobody can write (or be given)
    // references that weren't asked for.
    if (!data.letter_id) throw new VolunteerProgramError('Choose the request you’re answering', 400, 'MISSING_REQUEST');
    const letter = await VolunteerReferenceLetter.findById(data.letter_id);
    if (!letter) throw new VolunteerProgramError('We couldn’t find that request', 404, 'REFERENCE_NOT_FOUND');
    if (letter.referrer_id.toString() !== userId.toString()) {
      throw new VolunteerProgramError('That request was sent to someone else', 403, 'FORBIDDEN');
    }
    if (letter.status !== 'requested') {
      throw new VolunteerProgramError('You’ve already answered this request', 409, 'ALREADY_RESOLVED');
    }

    if (!data.body || data.body.trim().length < 20) {
      throw new VolunteerProgramError('Write at least 20 characters', 400, 'BODY_TOO_SHORT');
    }

    const profile = await VolunteerProfile.findById(letter.volunteer_profile_id);

    letter.body = data.body.trim();
    letter.relationship = data.relationship || letter.relationship;
    if (data.referrer_title) letter.referrer_title = data.referrer_title;
    letter.status = 'issued';
    letter.issued_at = new Date();
    letter.snapshot = {
      total_hours: profile?.total_hours || 0,
      total_assignments: profile?.total_assignments || 0,
      rating: profile?.rating || 0,
      proof_of_kindness_count: profile?.proof_of_kindness_count || 0,
    };
    await letter.validate();
    const claimed = await VolunteerReferenceLetter.updateOne({ _id: letter._id, status: 'requested' }, { $set: { status: 'issued' } });
    if (!claimed.modifiedCount) throw new VolunteerProgramError('You’ve already answered this request', 409, 'ALREADY_RESOLVED');
    await letter.save();

    if (profile) await this.credit(profile._id, { xp: VOLUNTEER_XP.reference_letter_received });
    this._tell(letter.volunteer_id, userId, 'volunteer_reference_issued');

    return letter.toObject();
  }

  /**
   * Referrer declines a reference request.
   */
  static async declineReference(userId, letterId, reason = null, isAdmin = false) {
    const letter = await VolunteerReferenceLetter.findById(letterId);
    if (!letter) throw new VolunteerProgramError('Reference request not found', 404, 'REFERENCE_NOT_FOUND');
    if (!isAdmin && letter.referrer_id.toString() !== userId.toString()) {
      throw new VolunteerProgramError('Not your reference request', 403, 'FORBIDDEN');
    }
    if (letter.status !== 'requested') {
      throw new VolunteerProgramError('You’ve already answered this request', 409, 'ALREADY_RESOLVED');
    }
    letter.status = 'declined';
    letter.decline_reason = reason ? String(reason).slice(0, 500) : null;
    await letter.save();
    this._tell(letter.volunteer_id, userId, 'volunteer_reference_declined', { reason: letter.decline_reason || undefined });
    return letter.toObject();
  }

  /**
   * List the caller's reference letters (as the volunteer).
   */
  static async listMyReferences(userId, { page = 1, limit = 20, status } = {}) {
    const skip = (page - 1) * limit;
    const query = { volunteer_id: userId };
    if (status) query.status = status;
    const [letters, total] = await Promise.all([
      VolunteerReferenceLetter.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('referrer_id', 'display_name username avatar_url')
        .lean(),
      VolunteerReferenceLetter.countDocuments(query),
    ]);
    return { letters, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * List reference requests addressed to the caller (as the referrer).
   */
  static async listReferenceRequests(userId, { page = 1, limit = 20, status } = {}) {
    const skip = (page - 1) * limit;
    const query = { referrer_id: userId };
    if (status) query.status = status;
    const [letters, total] = await Promise.all([
      VolunteerReferenceLetter.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('volunteer_id', 'display_name username avatar_url')
        .lean(),
      VolunteerReferenceLetter.countDocuments(query),
    ]);
    return { letters, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Volunteer toggles public sharing on an issued letter.
   */
  static async setReferenceVisibility(userId, letterId, isPublic) {
    const letter = await VolunteerReferenceLetter.findById(letterId);
    if (!letter || letter.volunteer_id.toString() !== userId.toString()) {
      throw new VolunteerProgramError('Reference not found', 404, 'REFERENCE_NOT_FOUND');
    }
    if (letter.status !== 'issued') {
      throw new VolunteerProgramError('Only issued references can be shared', 409, 'NOT_ISSUED');
    }
    letter.is_public = !!isPublic;
    if (isPublic) {
      letter.ensurePublicToken();
    }
    await letter.save();
    return {
      id: letter._id,
      is_public: letter.is_public,
      public_token: letter.is_public ? letter.public_token : null,
    };
  }

  /**
   * Public view of an issued, public reference by share token.
   */
  static async getPublicReference(token) {
    const letter = await VolunteerReferenceLetter.findOne({
      public_token: token,
      is_public: true,
      status: 'issued',
    }).populate('volunteer_id', 'display_name username avatar_url');
    if (!letter) throw new VolunteerProgramError('Reference not found', 404, 'REFERENCE_NOT_FOUND');
    return {
      ...letter.getPublicView(),
      volunteer: letter.volunteer_id,
    };
  }
}

module.exports = VolunteerProgramService;
module.exports.VolunteerProgramError = VolunteerProgramError;
