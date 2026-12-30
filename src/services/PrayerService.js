const crypto = require('crypto');
const mongoose = require('mongoose');
const Prayer = require('../models/Prayer');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const PrayerAnalytics = require('../models/PrayerAnalytics');
const AIModerationService = require('./AIModerationService');
const NotificationDispatcher = require('./NotificationDispatcher');
const cloudinaryService = require('../utils/cloudinaryService');
const { logger } = require('../utils/logger');
const EventBus = require('../events/EventBus');

const MOST_PER_DAY = 10;
const PAUSE_MS = 10 * 1000;
const REPORTS_TO_HOLD = 3;
const LONGEST_SECONDS = 60;

class PrayerError extends Error {
  constructor(message, statusCode = 400, code = 'PRAYER_ERROR') {
    super(message);
    this.name = 'PrayerError';
    this.statusCode = statusCode;
    this.code = code;
  }
}
const gone = () => new PrayerError('This prayer is no longer here', 404, 'PRAYER_NOT_FOUND');

/** The app knows a prayer by _id; older links and notices use prayer_id. */
const byRef = (ref) => {
  const id = String(ref || '');
  return { is_deleted: false, ...(mongoose.isObjectIdOrHexString(id) ? { _id: id } : { prayer_id: id }) };
};
const same = (a, b) => !!a && !!b && String(a) === String(b);
const setting = (campaign, key) => campaign.prayer_config?.settings?.[key];
/** Everything is allowed unless the organizer switched it off. */
const allows = (campaign, key) => setting(campaign, key) !== false;

const WHY = {
  profanity_detected: 'Some of the words may break our rules',
  spam_pattern: 'It looks like spam',
  inappropriate_content: 'It may be inappropriate',
  user_reported: 'Several people reported it',
};
const REPORTS = { spam: 'spam', profanity: 'bad language', inappropriate: 'inappropriate content', harassment: 'harassment', other: 'something else' };

/**
 * What a prayer looks like to someone. Who sent an unnamed one is never
 * included, not even for the organizer.
 */
function shape(p, { viewerId = null, owner = false } = {}) {
  return {
    _id: String(p._id),
    prayer_id: p.prayer_id,
    campaign_id: String(p.campaign_id?._id || p.campaign_id),
    type: p.type,
    content: p.content,
    audio_url: p.audio_url,
    audio_duration_seconds: p.audio_duration_seconds,
    video_url: p.video_url,
    video_thumbnail_url: p.video_thumbnail_url,
    video_duration_seconds: p.video_duration_seconds,
    is_anonymous: !!p.is_anonymous,
    supporter_name: p.is_anonymous || p.supporter_name === 'Anonymous' ? null : p.supporter_name || null,
    status: p.status,
    created_at: p.created_at,
    mine: same(p.supporter_id, viewerId),
    ...(owner && {
      visibility: p.visibility,
      report_count: p.report_count || 0,
      report_reasons: [...new Set((p.reported_by || []).map((r) => REPORTS[r.reason] || 'something else'))],
      flag_reason: WHY[p.flagged_reason] || null,
    }),
  };
}

class PrayerService {
  /** Checks that this prayer can be sent, before anything is uploaded. */
  static async _check(campaignId, supporterId, data, ipAddress) {
    const campaign = await Campaign.findOne({ _id: campaignId, is_deleted: { $ne: true } })
      .select('title creator_id status prayer_config')
      .lean();
    if (!campaign) throw new PrayerError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
    if (!campaign.prayer_config?.enabled || !['active', 'paused', 'completed'].includes(campaign.status)) {
      throw new PrayerError('This campaign isn’t taking prayers', 409, 'PRAYERS_OFF');
    }

    const sender =
      supporterId && (await User.findById(supporterId).select('display_name prayer_blocked prayer_block_until').lean());
    if (sender?.prayer_blocked && (!sender.prayer_block_until || sender.prayer_block_until > new Date())) {
      throw new PrayerError('You can’t send prayers right now. Contact support if you think this is a mistake.', 403, 'PRAYER_BLOCKED');
    }

    const kind = { text: 'written', voice: 'voice', video: 'video' }[data.type];
    if (kind && !allows(campaign, `allow_${data.type}_prayers`)) {
      throw new PrayerError(`This campaign isn’t taking ${kind} prayers`, 409, 'KIND_OFF');
    }
    if (kind && data.is_anonymous && !allows(campaign, 'anonymous_prayers')) {
      throw new PrayerError('The organizer asks people to add their name', 400, 'NAME_NEEDED');
    }

    // Guests are told apart by address, members by account.
    const who = supporterId ? { supporter_id: supporterId } : { supporter_id: null, ip_address: ipAddress };
    const recent = await Prayer.find({ campaign_id: campaign._id, ...who, created_at: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } })
      .select('created_at')
      .lean();
    if (recent.length >= MOST_PER_DAY) {
      throw new PrayerError(`You can send ${MOST_PER_DAY} prayers a day to a campaign. Come back tomorrow`, 429, 'DAILY_LIMIT');
    }
    if (recent.some((p) => Date.now() - new Date(p.created_at).getTime() < PAUSE_MS)) {
      throw new PrayerError('You’ve just sent a prayer. Wait a few seconds, then send another', 429, 'TOO_SOON');
    }
    return { campaign, sender };
  }

  /**
   * @param {Object} data type, content, is_anonymous, supporter_name
   * @param {Function} [upload] saves the recording and returns where it is
   */
  static async createPrayer(campaignId, supporterId, data, ipAddress, userAgent = '', upload = null) {
    const { campaign, sender } = await this._check(campaignId, supporterId, data, ipAddress);

    // A quiet prayer never carries a name.
    const anonymous = data.type === 'tap' || !!data.is_anonymous;
    const name = anonymous ? null : (data.supporter_name || sender?.display_name || '').trim().slice(0, 100) || null;

    let flaggedReason = null;
    const words = [data.type === 'text' && data.content, name].filter(Boolean).join('\n');
    if (words) {
      const verdict = await AIModerationService.moderateText({ content: words, targetType: 'prayer', userId: supporterId, persist: false }).catch(() => null);
      if (verdict?.decision === 'blocked') {
        throw new PrayerError('This goes against our community rules, so it wasn’t sent. Change the wording and try again.', 422, 'PRAYER_REFUSED');
      }
      if (verdict?.decision === 'flagged') flaggedReason = 'profanity_detected';
      else if (data.type === 'text' && this.isSpam(data.content)) flaggedReason = 'spam_pattern';
    }

    // A quiet prayer has nothing in it to check.
    const waits = data.type !== 'tap' && setting(campaign, 'require_approval') === true;
    const status = flaggedReason ? 'flagged' : waits ? 'submitted' : 'approved';
    const media = upload ? await upload() : {};

    let prayer;
    try {
      prayer = await Prayer.create({
        prayer_id: `prayer_${crypto.randomBytes(9).toString('base64url')}`,
        campaign_id: campaign._id,
        supporter_id: supporterId || null,
        type: data.type,
        content: data.type === 'text' ? data.content : undefined,
        ...media,
        is_anonymous: anonymous,
        visibility: status !== 'approved' ? 'private' : allows(campaign, 'prayers_public') ? 'public' : 'creator_only',
        status,
        approved_at: status === 'approved' ? new Date() : undefined,
        flagged_reason: flaggedReason,
        ip_address: ipAddress,
        user_agent: userAgent,
        creator_id: campaign.creator_id,
        campaign_title: campaign.title,
        supporter_name: name || undefined,
      });
    } catch (error) {
      if (media.cloudinary_public_id) await cloudinaryService.deleteMedia(media.cloudinary_public_id).catch(() => {});
      throw error;
    }

    if (supporterId) {
      await Campaign.updateOne({ _id: campaign._id }, { $addToSet: { 'prayer_metrics.unique_supporters_prayed': supporterId } });
    }
    const total = await this._recount(campaign._id);
    this.incrementDailyAnalytics(campaign._id, data.type);

    EventBus.emit('prayer:created', {
      prayer_id: prayer.prayer_id,
      campaign_id: String(campaign._id),
      campaign_title: campaign.title,
      creator_id: campaign.creator_id,
      supporter_id: supporterId,
      actor_name: name,
      type: data.type,
      status,
      flagged: !!flaggedReason,
    });
    if (total === campaign.prayer_config.prayer_goal) {
      NotificationDispatcher.notify({
        userId: campaign.creator_id,
        type: 'prayer_milestone',
        data: { campaign_id: String(campaign._id), campaign_title: campaign.title, milestone: total },
      });
    }
    return shape(prayer, { viewerId: supporterId });
  }

  /** The totals are counted from the prayers themselves, so they can't drift. */
  static async _recount(campaignId) {
    const counted = { campaign_id: campaignId, is_deleted: false, status: { $ne: 'rejected' } };
    const [total, open] = await Promise.all([
      Prayer.countDocuments(counted),
      Prayer.countDocuments({ ...counted, status: 'approved', visibility: 'public' }),
    ]);
    await Campaign.updateOne(
      { _id: campaignId },
      { $set: { 'prayer_metrics.total_prayers': total, 'prayer_metrics.public_prayers_count': open, 'prayer_metrics.updated_at': new Date() } }
    );
    return total;
  }

  /** Finds a prayer this person may decide about: its organizer, or staff. */
  static async _toDecide(ref, userId) {
    const prayer = await Prayer.findOne(byRef(ref)).lean();
    if (!prayer) throw gone();
    const [campaign, admin] = await Promise.all([
      Campaign.findById(prayer.campaign_id).select('creator_id title prayer_config').lean(),
      this.isUserAdmin(userId),
    ]);
    if (!campaign) throw gone();
    if (!admin && !same(campaign.creator_id, userId)) {
      throw new PrayerError('Only the organizer can do that', 403, 'NOT_YOURS');
    }
    return { prayer, campaign, admin };
  }

  static async approvePrayer(ref, userId) {
    const { prayer, campaign, admin } = await this._toDecide(ref, userId);
    if (!admin && prayer.status === 'rejected' && prayer.rejected_by && !same(prayer.rejected_by, userId)) {
      throw new PrayerError('Our team hid this prayer, so it can’t be shown', 403, 'HIDDEN_BY_STAFF');
    }
    const now = await Prayer.findOneAndUpdate(
      { _id: prayer._id, is_deleted: false },
      {
        $set: {
          status: 'approved',
          approved_at: new Date(),
          approved_by: userId,
          visibility: allows(campaign, 'prayers_public') ? 'public' : 'creator_only',
          flagged_reason: null,
          // Someone has looked at the reports, so they're settled.
          report_count: 0,
          rejected_by: null,
          rejection_reason: null,
          updated_at: new Date(),
        },
      },
      { new: true }
    ).lean();
    if (!now) throw gone();
    await this._recount(campaign._id);
    if (prayer.status !== 'approved') {
      EventBus.emit('prayer:approved', {
        prayer_id: prayer.prayer_id,
        campaign_id: String(campaign._id),
        campaign_title: campaign.title,
        creator_id: campaign.creator_id,
        supporter_id: prayer.supporter_id,
        shown: now.visibility === 'public',
      });
    }
    return shape(now, { viewerId: userId, owner: true });
  }

  static async rejectPrayer(ref, userId, reason = '') {
    const { prayer, campaign } = await this._toDecide(ref, userId);
    const words = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const now = await Prayer.findOneAndUpdate(
      { _id: prayer._id, is_deleted: false, status: { $ne: 'rejected' } },
      {
        $set: {
          status: 'rejected',
          visibility: 'private',
          rejected_at: new Date(),
          rejected_by: userId,
          rejection_reason: words || null,
          updated_at: new Date(),
        },
      },
      { new: true }
    ).lean();
    if (!now) return shape(prayer, { viewerId: userId, owner: true });
    await this._recount(campaign._id);
    EventBus.emit('prayer:rejected', {
      prayer_id: prayer.prayer_id,
      campaign_id: String(campaign._id),
      campaign_title: campaign.title,
      creator_id: campaign.creator_id,
      supporter_id: prayer.supporter_id,
      reason: words || undefined,
    });
    return shape(now, { viewerId: userId, owner: true });
  }

  static async reportPrayer(ref, reporterId, reason) {
    const prayer = await Prayer.findOne({ ...byRef(ref), status: { $ne: 'rejected' } }).lean();
    if (!prayer) throw gone();
    if (same(prayer.supporter_id, reporterId)) throw new PrayerError('This is your own prayer. You can take it back instead', 400, 'OWN_PRAYER');
    const now = await Prayer.findOneAndUpdate(
      { _id: prayer._id, 'reported_by.user_id': { $ne: new mongoose.Types.ObjectId(String(reporterId)) } },
      { $push: { reported_by: { user_id: reporterId, reason, reported_at: new Date() } }, $inc: { report_count: 1 } },
      { new: true }
    ).lean();
    if (!now) throw new PrayerError('You’ve already reported this prayer', 409, 'ALREADY_REPORTED');

    // Enough reports take it off the page until someone has looked.
    if (now.report_count >= REPORTS_TO_HOLD) {
      const held = await Prayer.updateOne(
        { _id: prayer._id, status: { $in: ['approved', 'submitted'] } },
        { $set: { status: 'flagged', flagged_reason: 'user_reported', flagged_at: new Date(), visibility: 'private' } }
      );
      if (held.modifiedCount) {
        await this._recount(prayer.campaign_id);
        NotificationDispatcher.notify({
          userId: prayer.creator_id,
          type: 'prayer_flagged',
          data: { campaign_id: String(prayer.campaign_id), campaign_title: prayer.campaign_title, prayer_id: prayer.prayer_id },
        });
      }
    }
    return { reported: true };
  }

  /** Whoever sent it can take it back. The organizer and staff can remove it. */
  static async softDeletePrayer(ref, userId) {
    const prayer = await Prayer.findOne(byRef(ref)).lean();
    if (!prayer) throw gone();
    if (!same(prayer.supporter_id, userId) && !same(prayer.creator_id, userId) && !(await this.isUserAdmin(userId))) {
      throw new PrayerError('You can only take back your own prayers', 403, 'NOT_YOURS');
    }
    const done = await Prayer.updateOne(
      { _id: prayer._id, is_deleted: false },
      {
        $set: { is_deleted: true, updated_at: new Date() },
        $unset: { content: 1, audio_url: 1, video_url: 1, video_thumbnail_url: 1, supporter_name: 1, cloudinary_public_id: 1 },
      }
    );
    if (!done.modifiedCount) throw gone();
    if (prayer.cloudinary_public_id) {
      cloudinaryService.deleteMedia(prayer.cloudinary_public_id).catch((error) => logger.warn(`Prayer recording not removed: ${error.message}`));
    }
    await this._recount(prayer.campaign_id);
    EventBus.emit('prayer:deleted', { prayer_id: prayer.prayer_id, campaign_id: String(prayer.campaign_id) });
    return { deleted: true };
  }

  static async getCampaignPrayerMetrics(campaignId, viewerId = null) {
    const campaign = await Campaign.findById(campaignId).select('creator_id prayer_config prayer_metrics.unique_supporters_prayed').lean();
    if (!campaign) throw new PrayerError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
    const owner = same(campaign.creator_id, viewerId);
    const goal = campaign.prayer_config?.prayer_goal || 100;
    const on = !!campaign.prayer_config?.enabled;
    if (!owner && !allows(campaign, 'show_prayer_count')) {
      return { count_hidden: true, prayer_goal: goal, prayer_config_enabled: on };
    }

    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const [counts, trend] = await Promise.all([
      Prayer.aggregate([
        { $match: { campaign_id: campaign._id, is_deleted: false, status: { $ne: 'rejected' } } },
        { $group: { _id: '$type', count: { $sum: 1 }, today: { $sum: { $cond: [{ $gte: ['$created_at', day] }, 1, 0] } } } },
      ]),
      owner ? PrayerAnalytics.getDailyTrend(campaign._id, 30) : [],
    ]);
    const breakdown = { tap: 0, text: 0, voice: 0, video: 0 };
    let total = 0;
    let today = 0;
    for (const row of counts) {
      breakdown[row._id] = row.count;
      total += row.count;
      today += row.today;
    }
    return {
      total_prayers: total,
      prayers_today: today,
      prayer_goal: goal,
      progress_percentage: Math.min(Math.round((total / goal) * 100), 100),
      breakdown,
      prayer_config_enabled: on,
      ...(owner && {
        unique_supporters: campaign.prayer_metrics?.unique_supporters_prayed?.length || 0,
        daily_trend: (trend || []).map((d) => ({ date: new Date(d.date).toISOString().slice(0, 10), count: d.prayers_submitted_today || 0 })),
      }),
    };
  }

  /** Prayers on the campaign page. The organizer also sees ones kept between them and the sender. */
  static async getCampaignPrayers(campaignId, { limit = 20, offset = 0, viewerId = null, owner = false } = {}) {
    const query = { campaign_id: new mongoose.Types.ObjectId(String(campaignId)), is_deleted: false, status: 'approved' };
    if (!owner) query.visibility = 'public';
    const [prayers, total] = await Promise.all([
      Prayer.find(query).sort({ created_at: -1, _id: -1 }).skip(offset).limit(limit).lean(),
      Prayer.countDocuments(query),
    ]);
    return { prayers: prayers.map((p) => shape(p, { viewerId, owner })), total, limit, offset };
  }

  /** Every prayer someone has sent, from any device. */
  static async listMine(userId, { limit = 20, offset = 0 } = {}) {
    const query = { supporter_id: userId, is_deleted: false };
    const [prayers, total] = await Promise.all([
      Prayer.find(query).sort({ created_at: -1, _id: -1 }).skip(offset).limit(limit).populate('campaign_id', 'title').lean(),
      Prayer.countDocuments(query),
    ]);
    return {
      prayers: prayers.map((p) => ({ ...shape(p, { viewerId: userId }), campaign_title: p.campaign_id?.title || p.campaign_title || null })),
      total,
      limit,
      offset,
    };
  }

  /** What needs the organizer: new prayers, held-back ones, and ones people reported. */
  static async getCreatorModerationQueue(campaignId, userId) {
    const campaign = await Campaign.findById(campaignId).select('creator_id').lean();
    if (!campaign) throw new PrayerError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
    if (!same(campaign.creator_id, userId)) throw new PrayerError('Only the organizer can see this', 403, 'NOT_YOURS');
    const base = { campaign_id: campaign._id, is_deleted: false };
    const list = async (query) => (await Prayer.find({ ...base, ...query }).sort({ created_at: -1 }).limit(100).lean()).map((p) => shape(p, { owner: true }));
    const [pending, flagged, reported] = await Promise.all([
      list({ status: 'submitted' }),
      list({ status: 'flagged' }),
      list({ status: 'approved', report_count: { $gt: 0 } }),
    ]);
    return { pending, flagged, reported, total: pending.length + flagged.length + reported.length };
  }

  static async getAdminModerationQueue({ limit = 20, offset = 0, status = 'flagged' } = {}) {
    const query = { is_deleted: false, ...(status !== 'all' && { status: String(status) }) };
    const [prayers, total] = await Promise.all([Prayer.getModerationQueue({ limit, offset, status }), Prayer.countDocuments(query)]);
    return { prayers, total, limit, offset };
  }

  /** Links, long runs of one character, or shouting. */
  static isSpam(text) {
    if (!text) return false;
    if ((text.match(/https?:\/\//g) || []).length > 2) return true;
    if (/(.)\1{9,}/.test(text)) return true;
    const letters = text.match(/\p{L}/gu) || [];
    return letters.length > 20 && letters.filter((c) => c !== c.toLowerCase()).length / letters.length > 0.7;
  }

  static async incrementDailyAnalytics(campaignId, type) {
    try {
      const day = await PrayerAnalytics.getOrCreateForToday(campaignId);
      await PrayerAnalytics.updateOne({ _id: day._id }, { $inc: { prayers_submitted_today: 1, [`${type}_prayers_today`]: 1 } });
    } catch (error) {
      logger.warn(`Prayer figures for the day not updated: ${error.message}`);
    }
  }

  static async isUserAdmin(userId) {
    const user = await User.findById(userId).select('role').lean();
    return user?.role === 'admin';
  }
}

module.exports = PrayerService;
module.exports.PrayerError = PrayerError;
module.exports.LONGEST_SECONDS = LONGEST_SECONDS;
