/**
 * ConfigService (AD-07 Platform Configuration)
 * -------------------------------------------------------------------------
 * The settings staff can change, and messages to every member. Only settings
 * something actually reads are offered here: a box that does nothing is worse
 * than no box. Fees are shown, not set: they come from the feeEngine.
 */

const PlatformSettings = require('../../models/PlatformSettings');
const BroadcastNotification = require('../../models/BroadcastNotification');
const Notification = require('../../models/Notification');
const User = require('../../models/User');
const AuditService = require('./AuditService');
const NotificationDispatcher = require('../NotificationDispatcher');
const { moderationRules, MODERATION_DEFAULTS } = require('../moderationRules');
const { WITHDRAWAL_FEE_RATE, DONATION_FEE_RATE, SHARE_RELOAD_FEE_RATE } = require('../../utils/feeEngine');

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

const SOCIAL = ['facebook', 'instagram', 'x', 'linkedin', 'tiktok', 'youtube'];
const webAddress = (text) => {
  try {
    const url = new URL(String(text || '').trim());
    if (['https:', 'http:'].includes(url.protocol) && url.hostname.includes('.')) return url.href.slice(0, 300);
  } catch {
    // Not an address. Refused below.
  }
  throw refuse(400, 'INVALID_LINK', `“${String(text || '').slice(0, 60)}” isn’t a full web address. It should start with https://`);
};

/** Each setting with its own check, so nothing broken can be saved. */
const CHECK = {
  moderation_rules: (value) => {
    const rules = {};
    for (const key of Object.keys(MODERATION_DEFAULTS)) {
      const n = Number(value[key] ?? MODERATION_DEFAULTS[key]);
      if (!Number.isInteger(n) || n < 1 || n > 100) throw refuse(400, 'INVALID_VALUE', 'Use whole numbers from 1 to 100');
      rules[key] = n;
    }
    if (rules.comment_report_hide_threshold < rules.comment_report_flag_threshold) {
      throw refuse(400, 'INVALID_VALUE', 'Hiding a comment can’t take fewer reports than flagging it');
    }
    return rules;
  },
  external_links: (value) => ({
    social: (Array.isArray(value.social) ? value.social : []).slice(0, 10).map(({ platform, url }) => {
      if (!SOCIAL.includes(platform)) throw refuse(400, 'INVALID_VALUE', 'Choose a social site from the list');
      return { platform, url: webAddress(url) };
    }),
    programs: (Array.isArray(value.programs) ? value.programs : []).slice(0, 10).map(({ label, url, kind }) => {
      if (!String(label || '').trim()) throw refuse(400, 'INVALID_VALUE', 'Give each program a name');
      return { label: String(label).trim().slice(0, 60), url: webAddress(url), kind: kind || 'other' };
    }),
  }),
};
const VALID_KEYS = Object.keys(CHECK);

class ConfigService {
  /** Everyone who can sign in. */
  static AUDIENCE = { deleted_at: null, blocked: { $ne: true } };

  static async getAll() {
    const [rules, links] = await Promise.all([this.getByKey('moderation_rules'), this.getByKey('external_links')]);
    return {
      moderation_rules: rules,
      external_links: links,
      fees: { donation: DONATION_FEE_RATE, share_budget: SHARE_RELOAD_FEE_RATE, withdrawal: WITHDRAWAL_FEE_RATE },
    };
  }

  static async getByKey(key) {
    this._assertKey(key);
    if (key === 'moderation_rules') return moderationRules();
    const { social = [], programs = [] } = (await PlatformSettings.getByKey(key))?.value || {};
    return { social, programs };
  }

  static async updateByKey(key, value, { adminId, req } = {}) {
    this._assertKey(key);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw refuse(400, 'INVALID_VALUE', 'There’s nothing to save');
    const next = CHECK[key](value);

    const existing = await PlatformSettings.getByKey(key);
    const updated = await PlatformSettings.updateByKey(key, next, adminId);

    await AuditService.record({
      adminId,
      action: 'config.updated',
      entityType: 'Settings',
      entityId: updated._id,
      description: { moderation_rules: 'Changed the rules for reports', external_links: 'Changed the footer links' }[key],
      changes: { before: existing?.value, after: next },
      metadata: { key },
      req,
    });
    return updated;
  }

  // ── Broadcast notifications ───────────────────────────────────────────

  static async listBroadcasts({ page = 1, limit = 20 } = {}) {
    const skip = (page - 1) * limit;
    const [broadcasts, total] = await Promise.all([
      BroadcastNotification.find({})
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('created_by', 'display_name email')
        .lean(),
      BroadcastNotification.countDocuments({}),
    ]);
    return { broadcasts, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 } };
  }

  static countAudience() {
    return User.countDocuments(this.AUDIENCE);
  }

  /**
   * Puts a notice in every member's list, straight away.
   * @param {number} confirmCount how many people the sender was told would get it
   */
  static async createBroadcast({ title, message, confirmCount, adminId, req }) {
    const heading = String(title || '').trim();
    const words = String(message || '').trim();
    if (!heading || !words) throw refuse(400, 'MISSING_FIELDS', 'Write a title and a message');
    if (heading.length > 150 || words.length > 2000) throw refuse(400, 'TOO_LONG', 'Keep the title under 150 letters and the message under 2,000');

    const people = await this.countAudience();
    if (Number(confirmCount) !== people) {
      throw refuse(409, 'COUNT_CHANGED', `This now goes to ${people} ${people === 1 ? 'person' : 'people'}. Check it and send it again`);
    }
    const justSent = await BroadcastNotification.exists({
      title: heading,
      message: words,
      status: { $in: ['scheduled', 'sent'] },
      created_at: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
    });
    if (justSent) throw refuse(409, 'ALREADY_SENT', 'You sent exactly this less than an hour ago');

    const broadcast = await BroadcastNotification.create({
      title: heading,
      message: words,
      status: 'scheduled',
      created_by: adminId,
      execution: { total_recipients: people, started_at: new Date() },
    });

    let sent = 0;
    let trouble = null;
    try {
      let batch = [];
      const deliver = async () => {
        const notices = await Notification.insertMany(
          batch.map((user) => ({ user_id: user._id, type: 'system_alert', title: heading, message: words, data: { custom_data: { broadcast_id: broadcast._id } } })),
          { ordered: false }
        );
        for (const notification of notices) {
          NotificationDispatcher.pushRealtime(notification.user_id, { notification, type: 'system_alert', title: heading, message: words, icon_emoji: notification.icon_emoji, color: notification.color, action_url: null, data: notification.data });
        }
        sent += notices.length;
        batch = [];
      };
      for await (const user of User.find(this.AUDIENCE).select('_id').lean().cursor()) {
        batch.push(user);
        if (batch.length === 500) await deliver();
      }
      if (batch.length) await deliver();
    } catch (error) {
      trouble = error;
    }

    broadcast.status = !trouble ? 'sent' : sent ? 'partially_sent' : 'failed';
    broadcast.sent_at = new Date();
    broadcast.execution.successful_sends = sent;
    broadcast.execution.failed_sends = Math.max(0, people - sent);
    broadcast.execution.completed_at = new Date();
    if (trouble) broadcast.execution.error_message = trouble.message;
    await broadcast.save();

    await AuditService.record({
      adminId,
      action: 'broadcast.sent',
      entityType: 'Content',
      entityId: broadcast._id,
      description: `Sent “${heading}” to ${sent} ${sent === 1 ? 'member' : 'members'}`,
      status: trouble ? 'failed' : 'success',
      req,
    });
    if (trouble) throw refuse(500, 'NOT_ALL_SENT', sent ? `Only ${sent} of ${people} people got it. Don’t send it again: ask whoever runs your server to look` : 'It wasn’t sent to anyone. Try again');
    return broadcast.toObject();
  }

  static _assertKey(key) {
    if (!VALID_KEYS.includes(key)) {
      const err = new Error('There’s no setting by that name');
      err.statusCode = 400;
      err.code = 'INVALID_SETTINGS_KEY';
      throw err;
    }
  }
}

ConfigService.VALID_KEYS = VALID_KEYS;
module.exports = ConfigService;
