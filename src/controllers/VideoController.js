/**
 * VideoController — HTTP boundary for the video platform.
 * Routes mounted at /api/videos.
 */

const mongoose = require('mongoose');
const VideoService = require('../services/VideoService');
const VideoRewardService = require('../services/VideoRewardService');
const Video = require('../models/Video');
const User = require('../models/User');
const winstonLogger = require('../utils/winstonLogger');

function fail(res, err, context) {
  const statusCode = err?.statusCode || 500;
  if (statusCode >= 500) {
    winstonLogger.error(`VideoController.${context} failed`, { message: err?.message, stack: err?.stack });
  }
  return res.status(statusCode).json({
    success: false,
    error: { code: err?.code || 'VIDEO_ERROR', message: statusCode < 500 || err?.name === 'VideoError' ? err.message : 'Something went wrong. Please try again.' },
  });
}

class VideoController {
  static async signUpload(req, res) {
    try {
      const data = VideoService.signUpload({ userId: req.user.userId });
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return fail(res, err, 'signUpload');
    }
  }

  static async create(req, res) {
    try {
      const { public_id, title, description, tags, visibility, campaign_id, is_veteran } = req.body || {};
      const doc = await VideoService.createFromUpload({
        userId: req.user.userId,
        publicId: public_id,
        title,
        description,
        tags,
        visibility,
        campaignId: campaign_id || null,
        isVeteran: !!is_veteran,
        req,
      });
      return res.status(201).json({ success: true, data: doc.toJSON() });
    } catch (err) {
      return fail(res, err, 'create');
    }
  }

  static async list(req, res) {
    try {
      const cursor = req.query.cursor || null;
      const limit = parseInt(req.query.limit, 10) || 20;
      let isVeteran = null;
      if (req.query.is_veteran === 'true') isVeteran = true;
      else if (req.query.is_veteran === 'false') isVeteran = false;
      const data = await VideoService.listFeed({
        cursor,
        limit,
        isVeteran,
        tag: req.query.tag || null,
        campaignId: req.query.campaign_id || null,
        viewerId: req.user?.userId || null,
      });
      return res.status(200).json({ success: true, ...data });
    } catch (err) {
      return fail(res, err, 'list');
    }
  }

  static async get(req, res) {
    try {
      const data = await VideoService.getFor(req.params.id, req.user || null);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return fail(res, err, 'get');
    }
  }

  static async mine(req, res) {
    try {
      return res.status(200).json({ success: true, data: await VideoService.listMine(req.user.userId) });
    } catch (err) {
      return fail(res, err, 'mine');
    }
  }

  static async remove(req, res) {
    try {
      await VideoService.remove({ id: req.params.id, actorId: req.user.userId, req });
      return res.status(200).json({ success: true });
    } catch (err) {
      return fail(res, err, 'remove');
    }
  }

  static async adminRemove(req, res) {
    try {
      const reason = String(req.body?.reason || '').trim().slice(0, 500) || null;
      await VideoService.remove({ id: req.params.id, actorId: req.user.userId, isAdmin: true, reason, req });
      return res.status(200).json({ success: true });
    } catch (err) {
      return fail(res, err, 'adminRemove');
    }
  }

  /** Counting must never get in the way of watching, so this always answers 204. */
  static count(field) {
    return async (req, res) => {
      await VideoService.count(req.params.id, field, req.user?.userId || null).catch(() => {});
      return res.status(204).end();
    };
  }

  /** Whether sharing a video earns credit right now, and how much. */
  static async rewardOffer(req, res) {
    try {
      return res.status(200).json({ success: true, data: await VideoRewardService.offer() });
    } catch (err) {
      return fail(res, err, 'rewardOffer');
    }
  }

  /**
   * POST /api/videos/:id/share — TASK-6.4.
   *
   * Idempotent via required `Idempotency-Key` header. The response shape is
   * fixed by the task's acceptance:
   *   { share_id, verification_status, reward_amount, reward_status }
   *
   * `share_id` here is the VideoReward._id — it's the identifier the caller
   * uses to look up the reward's state in subsequent polls.
   *
   * Replays return the ORIGINAL response verbatim (same share_id, same
   * verification_status) because the service short-circuits on the
   * (user, idempotency_key) unique index.
   */
  static async share(req, res) {
    try {
      const idempotencyKey =
        req.get('Idempotency-Key') || req.get('idempotency-key') || null;
      if (!idempotencyKey || idempotencyKey.length < 8) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Please refresh the page and try again.',
          },
        });
      }

      const { platform, external_post_url } = req.body || {};
      if (!platform) {
        return res.status(400).json({
          success: false,
          error: { code: 'PLATFORM_REQUIRED', message: 'Choose where you posted it.' },
        });
      }

      const [user, video] = await Promise.all([
        User.findById(req.user.userId),
        mongoose.isObjectIdOrHexString(req.params.id) ? Video.findById(req.params.id) : null,
      ]);
      if (!video) {
        return res.status(404).json({
          success: false,
          error: { code: 'VIDEO_NOT_FOUND', message: 'This video isn’t here any more.' },
        });
      }

      const { reward, replayed } = await VideoRewardService.requestReward({
        user,
        video,
        platform,
        externalPostUrl: external_post_url || null,
        idempotencyKey,
      });

      return res.status(replayed ? 200 : 201).json({
        success: true,
        data: {
          share_id: String(reward._id),
          verification_status: reward.verification_status,
          reward_amount: reward.amount_cents,
          reward_status:
            reward.verification_status === 'verified'
              ? 'paid'
              : reward.verification_status === 'rejected'
                ? 'rejected'
                : 'reserved',
          rejection_reason: reward.rejection_reason || null,
          replayed,
        },
      });
    } catch (err) {
      return fail(res, err, 'share');
    }
  }

  /** GET /api/videos/rewards/mine — list the caller's rewards (TASK-6.5 wiring). */
  static async myRewards(req, res) {
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
      const rows = await VideoRewardService.listForUser({
        user_id: req.user.userId,
        limit,
      });
      return res.status(200).json({ success: true, data: rows });
    } catch (err) {
      return fail(res, err, 'myRewards');
    }
  }

  // ── Admin ───────────────────────────────────────────────────────────
  static async listPending(req, res) {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 25;
      const data = await VideoService.listModerationQueue({ page, limit });
      return res.status(200).json({ success: true, ...data });
    } catch (err) {
      return fail(res, err, 'listPending');
    }
  }

  static async moderate(req, res) {
    try {
      const data = await VideoService.moderate({
        videoId: req.params.id,
        adminId: req.user.userId,
        decision: req.body?.decision,
        reason: req.body?.reason || null,
        req,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return fail(res, err, 'moderate');
    }
  }
}

module.exports = VideoController;
