/**
 * VideoService — upload signing, create, feed, detail, moderation state ops.
 * -------------------------------------------------------------------------
 * Why direct-to-Cloudinary (not stream-through-Node): a 1-hour phone video is
 * ~200MB. Streaming that through our Node process stalls event loops and
 * burns Render bandwidth. Instead we sign a short-lived upload token; the
 * client posts the file to Cloudinary directly and then calls our API with
 * the returned `public_id`.
 *
 * Security:
 *   - signUpload is auth-only. The signature is 10-minute lived and the
 *     `public_id` carries a user-scoped prefix so a stolen signature can only
 *     write under that user's own folder.
 *   - The upload preset (CLOUDINARY_VIDEO_UPLOAD_PRESET) must be configured
 *     signed-mode + max-duration + MIME whitelist. The preset is Cloudinary's
 *     enforcement point for duration/size — we check again on the webhook as
 *     defense in depth.
 *   - Moderation state machine lives here; `FeatureFlagService('video_auto_approve')`
 *     controls whether a processed video skips the manual queue (default off).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const { v2: cloudinary } = require('cloudinary');

// Configure the SDK at module load so cloudinary.api.resource() and
// cloudinary.url() work in this file. signUpload() does its own HMAC with the
// secret passed inline, but the resource lookup used by the auto-advance path
// below reads the global config and silently fails without it.
if (!cloudinary.config().api_key) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const Video = require('../models/Video');
const Campaign = require('../models/Campaign');
const AIModerationService = require('./AIModerationService');
const FeatureFlagService = require('./FeatureFlagService');
const AuditLogger = require('./AuditLogger');
const NotificationDispatcher = require('./NotificationDispatcher');
const winstonLogger = require('../utils/winstonLogger');

const SIGN_TTL_S = 10 * 60; // 10 minutes
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 10_000;
const MAX_TAGS = 20;

class VideoError extends Error {
  constructor(message, statusCode = 400, code = 'VIDEO_ERROR') {
    super(message);
    this.name = 'VideoError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    winstonLogger.error(`VideoService: ${name} is not configured`);
    throw new VideoError('Video uploads aren’t available right now. Please try again later.', 503, 'VIDEO_NOT_CONFIGURED');
  }
  return v;
}

const maxSeconds = () => Number(process.env.VIDEO_MAX_DURATION_S || 600);
const notFound = () => new VideoError('This video isn’t here any more.', 404, 'VIDEO_NOT_FOUND');
const autoApproves = async () =>
  process.env.NODE_ENV !== 'production' ||
  FeatureFlagService.isEnabled('video_auto_approve_v1').catch(() => false);

/** Copies what Cloudinary knows about the file onto the video. */
function fillFrom(doc, resource) {
  const id = doc.cloudinary_public_id;
  doc.hls_url = cloudinary.url(id, { resource_type: 'video', format: 'm3u8', streaming_profile: 'auto', secure: true });
  // Phones often send .mov, which some browsers can't play.
  doc.mp4_url =
    resource.format === 'mp4' ? resource.secure_url : cloudinary.url(id, { resource_type: 'video', format: 'mp4', secure: true });
  doc.thumbnail_url = cloudinary.url(id, {
    resource_type: 'video',
    format: 'jpg',
    secure: true,
    transformation: [{ width: 640, crop: 'fill' }, { start_offset: '0.5' }],
  });
  doc.duration_s = Math.round(resource.duration || 0);
  doc.width = resource.width || 0;
  doc.height = resource.height || 0;
  doc.byte_size = resource.bytes || 0;
}

function publish(doc) {
  doc.status = 'published';
  doc.published_at = new Date();
  doc.moderation.review_status = 'approved';
  doc.moderation.auto_approved = true;
  doc.moderation.reviewed_at = new Date();
}

const destroyFile = (publicId) =>
  cloudinary.uploader
    .destroy(publicId, { resource_type: 'video', invalidate: true })
    .catch((err) => winstonLogger.warn('VideoService: file not deleted', { publicId, message: err?.message }));

class VideoService {
  /**
   * Return the parameters a client needs to upload directly to Cloudinary.
   *
   * The returned signature covers only `timestamp`, `public_id`, `upload_preset`,
   * `folder`, and `type`. The client sends the file + these params to
   * https://api.cloudinary.com/v1_1/<cloud>/video/upload.
   */
  static signUpload({ userId }) {
    const cloudName = requireEnv('CLOUDINARY_CLOUD_NAME');
    const apiKey = requireEnv('CLOUDINARY_API_KEY');
    const apiSecret = requireEnv('CLOUDINARY_API_SECRET');
    const uploadPreset = requireEnv('CLOUDINARY_VIDEO_UPLOAD_PRESET');

    if (!userId) throw new VideoError('userId required', 400, 'VIDEO_SIGN_BAD_INPUT');

    const timestamp = Math.floor(Date.now() / 1000);
    // User-scoped folder prevents a stolen signature from writing into
    // another user's area. The public_id is the leaf only — Cloudinary
    // concatenates `folder + "/" + public_id` to form the stored id, so
    // including the folder in both would double the prefix.
    const folder = `honestneed/videos/${String(userId)}`;
    const rnd = crypto.randomBytes(8).toString('hex');
    const publicIdLeaf = `${timestamp}_${rnd}`;
    // What Cloudinary will actually store this as — this is the id the
    // backend later uses to look the resource up.
    const storedPublicId = `${folder}/${publicIdLeaf}`;

    const paramsToSign = {
      folder,
      public_id: publicIdLeaf,
      timestamp,
      upload_preset: uploadPreset,
    };

    const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

    return {
      cloud_name: cloudName,
      api_key: apiKey,
      upload_preset: uploadPreset,
      folder,
      // The browser sends this to Cloudinary as `public_id` (leaf only).
      public_id: publicIdLeaf,
      // What the browser passes back to our /api/videos create endpoint so we
      // can look the asset up. Mirrors what Cloudinary itself returns in
      // `public_id` on a successful upload.
      stored_public_id: storedPublicId,
      timestamp,
      signature,
      // How long the client has before the signature is useless.
      expires_in_s: SIGN_TTL_S,
      upload_url: `https://api.cloudinary.com/v1_1/${cloudName}/video/upload`,
    };
  }

  /**
   * Register a video row after the client's direct Cloudinary upload succeeded.
   * Idempotent on (owner_id, cloudinary_public_id).
   */
  static async createFromUpload({ userId, publicId, title, description = '', tags = [], visibility = 'public', campaignId = null, isVeteran = false, req = null }) {
    if (!publicId) throw new VideoError('Your video didn’t finish uploading. Please try again.', 400, 'VIDEO_MISSING_PUBLIC_ID');
    if (typeof title !== 'string' || !title.trim()) throw new VideoError('Give your video a title.', 400, 'VIDEO_MISSING_TITLE');
    const safeTitle = String(title).trim().slice(0, MAX_TITLE);
    const safeDescription = String(description || '').slice(0, MAX_DESCRIPTION);
    const safeTags = (Array.isArray(tags) ? tags : []).slice(0, MAX_TAGS).map((t) => String(t).slice(0, 40));
    if (!['public', 'unlisted', 'community'].includes(visibility)) visibility = 'public';
    // Prefix check — the row must correspond to a public_id that the user
    // was authorised to produce via signUpload. Prevents an attacker from
    // claiming another user's upload.
    const expectedPrefix = `honestneed/videos/${String(userId)}/`;
    if (!String(publicId).startsWith(expectedPrefix)) {
      throw new VideoError('That video belongs to someone else.', 403, 'VIDEO_FOREIGN_PUBLIC_ID');
    }

    const existing = await Video.findOne({ owner_id: userId, cloudinary_public_id: publicId });
    if (existing) return existing;

    let campaign = null;
    if (campaignId) {
      campaign = mongoose.isObjectIdOrHexString(campaignId)
        ? await Campaign.findOne({ _id: campaignId, creator_id: userId, is_deleted: { $ne: true } }).select('_id').lean()
        : null;
      if (!campaign) throw new VideoError('You can only link a video to your own campaign.', 403, 'VIDEO_FOREIGN_CAMPAIGN');
    }

    const verdict = await AIModerationService.moderateText({
      content: `${safeTitle}\n${safeDescription}`,
      targetType: 'other',
      userId,
    }).catch(() => null);
    if (verdict?.decision === 'blocked') {
      throw new VideoError(
        'The title or description goes against our community rules. Change the wording and try again.',
        422,
        'VIDEO_WORDS_BLOCKED'
      );
    }

    let resource = null;
    try {
      resource = await cloudinary.api.resource(publicId, { resource_type: 'video' });
    } catch (err) {
      if ((err?.error?.http_code || err?.http_code) === 404) {
        throw new VideoError('Your video didn’t finish uploading. Please try again.', 400, 'VIDEO_FILE_MISSING');
      }
      // The webhook or the review page fills these in later.
      winstonLogger.warn('VideoService: file details not available yet', { publicId, message: err?.message || err?.error?.message });
    }
    if (resource && resource.duration > maxSeconds() + 1) {
      await destroyFile(publicId);
      throw new VideoError(`Keep your video under ${Math.round(maxSeconds() / 60)} minutes.`, 400, 'VIDEO_TOO_LONG');
    }

    const doc = new Video({
      owner_id: userId,
      campaign_id: campaign?._id || null,
      title: safeTitle,
      description: safeDescription,
      tags: safeTags,
      cloudinary_public_id: publicId,
      visibility,
      is_veteran_content: !!isVeteran,
      status: 'uploading',
    });
    if (resource) {
      fillFrom(doc, resource);
      doc.status = 'processing';
      if (verdict?.decision !== 'flagged' && (await autoApproves())) publish(doc);
    }
    await doc.save();

    await AuditLogger.record({
      req,
      actor: { _id: userId },
      action: 'video.created',
      entityType: 'Video',
      entityId: doc._id,
      metadata: { public_id: publicId },
    });

    return doc;
  }

  /**
   * Public feed query. Cursor-based so new writes don't disturb page results.
   */
  static async listFeed({ cursor = null, limit = 20, isVeteran = null, tag = null, campaignId = null, viewerId = null } = {}) {
    const safeLimit = Math.min(Math.max(1, limit), 50);
    const filter = Video.publicQuery(viewerId ? {} : { visibility: 'public' });
    if (isVeteran === true) filter.is_veteran_content = true;
    if (isVeteran === false) filter.is_veteran_content = false;
    if (tag) filter.tags = String(tag);
    if (campaignId) {
      if (!mongoose.isObjectIdOrHexString(campaignId)) return { items: [], next_cursor: null, limit: safeLimit };
      filter.campaign_id = campaignId;
    }

    if (cursor) {
      const [tsMs, idStr] = String(cursor).split('_');
      const ts = Number(tsMs);
      if (ts > 0 && ts < 8.64e15 && mongoose.isObjectIdOrHexString(idStr)) {
        filter.$or = [
          { created_at: { $lt: new Date(ts) } },
          { created_at: new Date(ts), _id: { $lt: idStr } },
        ];
      }
    }

    const items = await Video.find(filter)
      .sort({ created_at: -1, _id: -1 })
      .limit(safeLimit + 1)
      .populate('owner_id', 'display_name username avatar_url verified')
      .lean();

    let nextCursor = null;
    const page = items.slice(0, safeLimit);
    if (items.length > safeLimit) {
      const last = page[page.length - 1];
      nextCursor = `${new Date(last.created_at).getTime()}_${String(last._id)}`;
    }
    // Lean reads skip toJSON — strip moderation manually.
    const safe = page.map((v) => {
      // eslint-disable-next-line no-unused-vars
      const { moderation, processing_error, removed_at, rejected_at, ...rest } = v;
      return rest;
    });
    return { items: safe, next_cursor: nextCursor, limit: safeLimit };
  }

  /**
   * One video. Until it's published only its owner and staff can open it, and
   * the owner is told why if it was turned down.
   */
  static async getFor(id, viewer = null) {
    if (!mongoose.isObjectIdOrHexString(id)) throw notFound();
    const doc = await Video.findById(id).populate('owner_id', 'display_name username avatar_url verified');
    if (!doc || doc.status === 'removed') throw notFound();
    const owner = !!viewer && String(doc.owner_id?._id) === String(viewer.userId);
    const staff = !!viewer?.roles?.includes('admin');
    if (!owner && !staff) {
      if (doc.status !== 'published') throw notFound();
      if (doc.visibility === 'community' && !viewer) {
        throw new VideoError('Log in to watch this video.', 401, 'VIDEO_MEMBERS_ONLY');
      }
    }
    const out = doc.toJSON();
    if ((owner || staff) && doc.status === 'rejected') out.rejection_reason = doc.moderation?.rejection_reason || null;
    return out;
  }

  /** Everything a member has uploaded, including what's still being checked. */
  static async listMine(userId) {
    const rows = await Video.find({ owner_id: userId, status: { $ne: 'removed' } }).sort({ created_at: -1 }).limit(100);
    return rows.map((v) => v.toJSON());
  }

  /** Takes a video down. Owners delete the file too; staff keep it as a record. */
  static async remove({ id, actorId, isAdmin = false, reason = null, req = null }) {
    if (!mongoose.isObjectIdOrHexString(id)) throw notFound();
    const doc = await Video.findOneAndUpdate(
      { _id: id, status: { $ne: 'removed' }, ...(isAdmin ? {} : { owner_id: actorId }) },
      { $set: { status: 'removed', removed_at: new Date() } },
      { new: true }
    );
    if (!doc) throw notFound();
    if (!isAdmin) await destroyFile(doc.cloudinary_public_id);
    else if (String(doc.owner_id) !== String(actorId)) {
      NotificationDispatcher.notify({
        userId: doc.owner_id,
        type: 'video_rejected',
        data: { video_id: String(doc._id), video_title: doc.title, reason },
        overrides: { title: 'We took down your video', message: `“${doc.title}” was taken down.${reason ? ` The reason: ${reason}` : ''}`, action_url: '/support/new' },
      });
    }
    await AuditLogger.record({
      req,
      actor: { _id: actorId },
      action: isAdmin ? 'video.admin_removed' : 'video.owner_removed',
      entityType: 'Video',
      entityId: doc._id,
      metadata: { reason },
    });
  }

  /** Adds one view or share. A maker watching their own video doesn't count. */
  static async count(id, field, viewerId = null) {
    if (!mongoose.isObjectIdOrHexString(id)) return;
    await Video.updateOne(
      { _id: id, status: 'published', ...(viewerId ? { owner_id: { $ne: viewerId } } : {}) },
      { $inc: { [field]: 1 } },
      { timestamps: false }
    );
  }

  /**
   * Cloudinary webhook handoff. Idempotent on (public_id, notification_type).
   */
  static async applyProcessingWebhook(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new VideoError('Malformed webhook payload', 400, 'VIDEO_WEBHOOK_MALFORMED');
    }
    const publicId = payload.public_id;
    const type = payload.notification_type;
    if (!publicId || !type) {
      throw new VideoError('Missing public_id/notification_type', 400, 'VIDEO_WEBHOOK_MALFORMED');
    }

    const doc = await Video.findOne({ cloudinary_public_id: publicId });
    if (!doc) {
      winstonLogger.warn('Cloudinary video webhook for unknown public_id', { publicId, type });
      return { applied: false, reason: 'unknown_public_id' };
    }

    // Replay / out-of-order protection: never transition BACK from a terminal
    // status via a webhook.
    if (['removed', 'rejected'].includes(doc.status)) {
      return { applied: false, reason: 'terminal_state' };
    }

    if (type === 'upload' || type === 'eager') {
      // Successful transcode. Prefer eager (HLS variants ready).
      doc.hls_url = payload.eager?.find?.((e) => e.format === 'm3u8')?.secure_url || doc.hls_url;
      if (payload.secure_url && (payload.format === 'mp4' || !doc.mp4_url)) doc.mp4_url = payload.secure_url;
      doc.thumbnail_url = payload.thumbnail_url || doc.thumbnail_url || null;
      doc.duration_s = Number(payload.duration || doc.duration_s || 0);
      doc.width = Number(payload.width || doc.width || 0);
      doc.height = Number(payload.height || doc.height || 0);
      doc.byte_size = Number(payload.bytes || doc.byte_size || 0);

      // Already live or approved: only the file details needed updating.
      if (doc.status === 'published') {
        await doc.save();
        return { applied: true, status: doc.status };
      }
      if (doc.status === 'uploading') doc.status = 'processing';

      // Defense-in-depth: even if the preset was misconfigured, reject here.
      const maxDur = maxSeconds();
      if (doc.duration_s > maxDur + 1) {
        doc.status = 'rejected';
        doc.rejected_at = new Date();
        doc.moderation.review_status = 'rejected';
        doc.moderation.rejection_reason = `It’s longer than ${Math.round(maxDur / 60)} minutes`;
        await doc.save();
        return { applied: true, status: 'rejected', reason: 'duration_exceeded' };
      }

      // Auto-approve path (feature-flag gated). Default OFF — manual queue wins.
      const autoApprove = await FeatureFlagService.isEnabled('video_auto_approve_v1').catch(() => false);
      if (autoApprove) publish(doc);
      await doc.save();
      return { applied: true, status: doc.status };
    }

    if (type === 'error' || type === 'failed') {
      doc.status = 'rejected';
      doc.rejected_at = new Date();
      doc.processing_error = payload.error?.message || payload.message || 'Processing failed';
      await doc.save();
      return { applied: true, status: 'rejected', reason: 'processing_failed' };
    }

    // Unknown notification types (eager_queued, pending_delete, …) are no-ops.
    return { applied: false, reason: `ignored_type:${type}` };
  }

  /**
   * Admin: list pending moderation queue.
   */
  static async listModerationQueue({ page = 1, limit = 25 } = {}) {
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const skip = (Math.max(1, page) - 1) * safeLimit;
    const filter = {
      'moderation.review_status': { $in: ['pending', 'flagged'] },
      status: { $in: ['processing', 'uploading'] },
    };
    const [items, total] = await Promise.all([
      Video.find(filter)
        .sort({ created_at: 1 }) // oldest-first — fairness
        .skip(skip)
        .limit(safeLimit)
        .populate('owner_id', 'display_name email'),
      Video.countDocuments(filter),
    ]);
    // Finish any upload whose file details never reached us, so staff can watch it.
    await Promise.all(
      items
        .filter((v) => !v.mp4_url)
        .map(async (v) => {
          try {
            fillFrom(v, await cloudinary.api.resource(v.cloudinary_public_id, { resource_type: 'video' }));
            v.status = 'processing';
            await v.save();
          } catch (err) {
            winstonLogger.warn('VideoService: could not finish an upload', { id: String(v._id), message: err?.message || err?.error?.message });
          }
        })
    );
    return { items: items.map((v) => v.toAdminJSON()), total, page, limit: safeLimit };
  }

  /**
   * Admin moderation action: approve or reject with reason.
   * Guarded `findOneAndUpdate` — a second concurrent action from another admin
   * loses cleanly.
   */
  static async moderate({ videoId, adminId, decision, reason = null, req = null }) {
    if (!['approve', 'reject'].includes(decision)) {
      throw new VideoError('Choose whether to approve it or turn it down.', 400, 'VIDEO_MOD_BAD_DECISION');
    }
    if (!mongoose.isObjectIdOrHexString(videoId)) throw notFound();
    const now = new Date();
    const guard = {
      _id: videoId,
      ...(decision === 'approve' ? { mp4_url: { $ne: null } } : {}),
      'moderation.review_status': { $in: ['pending', 'flagged'] },
      status: { $in: ['processing', 'uploading'] },
    };

    const update =
      decision === 'approve'
        ? {
            $set: {
              status: 'published',
              published_at: now,
              'moderation.review_status': 'approved',
              'moderation.reviewed_by': adminId,
              'moderation.reviewed_at': now,
              'moderation.review_notes': reason || null,
            },
          }
        : {
            $set: {
              status: 'rejected',
              rejected_at: now,
              'moderation.review_status': 'rejected',
              'moderation.reviewed_by': adminId,
              'moderation.reviewed_at': now,
              'moderation.rejection_reason': reason || null,
            },
          };

    const updated = await Video.findOneAndUpdate(guard, update, { new: true });
    if (!updated) {
      throw new VideoError(
        'This video has already been checked, or its file isn’t ready yet.',
        409,
        'VIDEO_NOT_MODERATABLE'
      );
    }

    await AuditLogger.record({
      req,
      actor: { _id: adminId },
      action: `video.moderation.${decision}`,
      entityType: 'Video',
      entityId: updated._id,
      metadata: { reason: reason || null },
    });

    // Notify the creator.
    try {
      await NotificationDispatcher.notify({
        userId: updated.owner_id,
        type: decision === 'approve' ? 'video_published' : 'video_rejected',
        data: {
          video_id: String(updated._id),
          video_title: updated.title,
          reason: reason || null,
        },
      });
    } catch (err) {
      winstonLogger.warn('VideoService.moderate: notification failed', { message: err.message });
    }

    return updated.toAdminJSON();
  }
}

module.exports = VideoService;
module.exports.VideoError = VideoError;
