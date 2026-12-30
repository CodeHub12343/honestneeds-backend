/**
 * Members reporting a campaign, post, comment or video.
 *
 * Every report lands in the staff "Reports" list against the person who made
 * the thing, with a link to it. The person reported is never told who sent it.
 */
const mongoose = require('mongoose');
const UserReport = require('../models/UserReport');
const Campaign = require('../models/Campaign');
const CommunityPost = require('../models/CommunityPost');
const CommunityPostComment = require('../models/CommunityPostComment');
const Video = require('../models/Video');
const winstonLogger = require('../utils/winstonLogger');

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const short = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);

/** How to find each kind of thing, who made it, and where staff can see it. */
const KINDS = {
  campaign: {
    find: (id) => Campaign.findOne({ _id: id, is_deleted: { $ne: true }, status: { $ne: 'draft' } }).select('title creator_id'),
    by: (x) => x.creator_id,
    title: (x) => short(x.title),
    path: (x) => `/campaigns/${x._id}`,
  },
  post: {
    find: (id) => CommunityPost.findOne({ _id: id, status: { $ne: 'removed' } }).select('body author_id'),
    by: (x) => x.author_id,
    title: (x) => short(x.body),
    path: (x) => `/community#${x._id}`,
  },
  comment: {
    find: (id) => CommunityPostComment.findOne({ _id: id, status: { $ne: 'removed' } }).select('body author_id post_id'),
    by: (x) => x.author_id,
    title: (x) => short(x.body),
    path: (x) => `/community#${x.post_id}`,
  },
  video: {
    find: (id) => Video.findOne({ _id: id, status: { $ne: 'removed' } }).select('title owner_id'),
    by: (x) => x.owner_id,
    title: (x) => short(x.title),
    path: (x) => `/videos/${x._id}`,
  },
};

const SEVERITY = { scam_fraud: 'high', harassment: 'high', violence: 'critical', sexual_abuse: 'critical', fake_profile: 'medium', inappropriate_content: 'medium' };
const REASONS = UserReport.schema.path('reason').enumValues;

class ReportService {
  static async file({ reporterId, kind, id, reason, details = '' }) {
    const about = KINDS[kind];
    if (!about) throw refuse(400, 'INVALID_KIND', 'We can’t tell what you’re reporting');
    if (!REASONS.includes(reason)) throw refuse(400, 'INVALID_REASON', 'Choose what’s wrong');
    const thing = mongoose.isValidObjectId(id) && (await about.find(id).lean());
    if (!thing || !about.by(thing)) throw refuse(404, 'NOT_FOUND', 'That isn’t here any more, so there’s nothing to report');
    const owner = about.by(thing);
    if (String(owner) === String(reporterId)) throw refuse(400, 'OWN_ITEM', 'This is yours, so you can’t report it');

    const mine = { reporter_id: reporterId, 'about.item_id': thing._id, status: { $in: ['open', 'investigating'] } };
    const words = String(details || '').trim().slice(0, 2000);
    // Sending it twice counts once, even if both arrive together.
    const { upsertedCount } = await UserReport.updateOne(
      mine,
      {
        $setOnInsert: {
          report_id: `REPORT-${new mongoose.Types.ObjectId()}`,
          reported_user_id: owner,
          reason,
          severity: SEVERITY[reason] || 'low',
          description: words,
          // Which thing it is comes from the search above.
          'about.kind': kind,
          'about.title': about.title(thing),
          'about.path': about.path(thing),
          status: 'open',
          action_taken: 'none',
        },
      },
      { upsert: true }
    ).catch((error) => {
      if (error.code === 11000) return { upsertedCount: 0 };
      throw error;
    });

    if (upsertedCount && kind === 'campaign') {
      await require('./admin/ModerationService').registerCampaignReport(thing._id);
    }
    if (upsertedCount) winstonLogger.info('Something was reported', { kind, item: String(thing._id), reason });
    return { already_reported: !upsertedCount };
  }
}

module.exports = ReportService;
