const express = require('express');
const router = express.Router();
const multer = require('multer');
const mongoose = require('mongoose');
const PrayerService = require('../services/PrayerService');
const Campaign = require('../models/Campaign');
const { PrayerError, LONGEST_SECONDS } = PrayerService;
const { authMiddleware, optionalAuthMiddleware } = require('../middleware/authMiddleware');
const { staff, PERMISSIONS } = require('../middleware/staff');
const cloudinaryService = require('../utils/cloudinaryService');
const winstonLogger = require('../utils/winstonLogger');
const { validatePrayerSubmission, validatePrayerReport } = require('../validators/prayerValidators');

/**
 * Prayers for a campaign.
 *
 * Mounted twice: at /api/campaigns and at /api. A campaign can be named by its
 * _id or its CAMP- number, a prayer by its _id or its prayer_ number.
 */
const RECORDING = { audio_file: /^(audio\/|video\/webm)/, video_file: /^video\// };
const recordings = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    RECORDING[file.fieldname]?.test(file.mimetype)
      ? cb(null, true)
      : cb(new PrayerError('We can’t use that kind of file. Record your prayer again', 400, 'BAD_RECORDING')),
}).fields([
  { name: 'audio_file', maxCount: 1 },
  { name: 'video_file', maxCount: 1 },
]);
const takeRecording = (req, res, next) =>
  recordings(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      return next(new PrayerError(error.code === 'LIMIT_FILE_SIZE' ? 'That recording is too large. Try a shorter one' : 'We couldn’t read that recording. Try again', 400, 'BAD_RECORDING'));
    }
    return next(error);
  });

const run = (work) => (req, res, next) => Promise.resolve(work(req, res)).catch(next);
const page = (query, most) => ({
  limit: Math.min(most, Math.max(1, parseInt(query.limit, 10) || 20)),
  offset: Math.min(100000, Math.max(0, parseInt(query.offset, 10) || 0)),
});
/** Turns a list of rule breaks into the first one, in words. */
const checked = (check, body) => {
  try {
    return check(body);
  } catch (error) {
    const first = Array.isArray(error.errors) ? error.errors[0]?.message : null;
    throw new PrayerError(first || 'Check your prayer and try again', 422, 'VALIDATION_ERROR');
  }
};

router.param('campaignId', async (req, res, next, value) => {
  try {
    const campaign = await Campaign.findByIdOrCampaignId(value).select('_id creator_id status is_deleted').lean();
    // Drafts don't exist to anyone but their owner, who has nothing to see here yet.
    if (!campaign || campaign.is_deleted || campaign.status === 'draft') {
      return res.status(404).json({ success: false, message: 'Campaign not found' });
    }
    req.params.campaignId = campaign._id.toString();
    req.prayerCampaign = campaign;
    return next();
  } catch (error) {
    return res.status(404).json({ success: false, message: 'Campaign not found' });
  }
});
const owns = (req) => !!req.user && String(req.prayerCampaign.creator_id) === String(req.user.id);

// ── On a campaign ───────────────────────────────────────────────

router.get(
  '/campaigns/:campaignId/prayers/metrics',
  optionalAuthMiddleware,
  run(async (req, res) => {
    res.json({ success: true, data: await PrayerService.getCampaignPrayerMetrics(req.params.campaignId, req.user?.id) });
  })
);

router.get(
  '/campaigns/:campaignId/prayers/moderation-queue',
  authMiddleware,
  run(async (req, res) => {
    res.json({ success: true, data: await PrayerService.getCreatorModerationQueue(req.params.campaignId, req.user.id) });
  })
);

router.get(
  '/campaigns/:campaignId/prayers',
  optionalAuthMiddleware,
  run(async (req, res) => {
    const { prayers, ...pagination } = await PrayerService.getCampaignPrayers(req.params.campaignId, {
      ...page(req.query, 100),
      viewerId: req.user?.id,
      owner: owns(req),
    });
    res.json({ success: true, data: prayers, pagination });
  })
);

/** Body: type, content, is_anonymous, supporter_name, and one recording for a voice or video prayer. */
router.post(
  '/campaigns/:campaignId/prayers',
  optionalAuthMiddleware,
  takeRecording,
  run(async (req, res) => {
    const { campaignId } = req.params;
    const data = checked(validatePrayerSubmission, {
      type: req.body.type,
      content: req.body.content,
      supporter_name: req.body.supporter_name,
      is_anonymous: req.body.is_anonymous === 'true' || req.body.is_anonymous === true,
    });

    const video = data.type === 'video';
    let upload = null;
    if (video || data.type === 'voice') {
      const file = req.files?.[video ? 'video_file' : 'audio_file']?.[0];
      if (!file) throw new PrayerError('Record your prayer first', 400, 'NO_RECORDING');
      const kind = video ? 'video' : 'audio';
      upload = async () => {
        let saved;
        try {
          saved = await (video ? cloudinaryService.uploadVideo : cloudinaryService.uploadAudio)(file.buffer, campaignId, new mongoose.Types.ObjectId().toString());
        } catch (error) {
          winstonLogger.error('Prayer recording not saved', { campaignId, error: error.message });
          throw new PrayerError('Your recording didn’t upload. Check your connection and try again', 502, 'UPLOAD_FAILED');
        }
        // A second over is only the time it takes to press stop.
        if (saved.duration > LONGEST_SECONDS + 5) {
          await cloudinaryService.deleteMedia(saved.publicId).catch(() => {});
          throw new PrayerError('Keep your recording under a minute', 400, 'TOO_LONG');
        }
        return {
          [`${kind}_url`]: saved.url,
          [`${kind}_duration_seconds`]: Math.min(LONGEST_SECONDS, Math.max(1, Math.round(saved.duration || 1))),
          ...(video && saved.thumbnailUrl && { video_thumbnail_url: saved.thumbnailUrl }),
          cloudinary_public_id: saved.publicId,
        };
      };
    }

    const prayer = await PrayerService.createPrayer(campaignId, req.user?.id || null, data, req.ip, req.get('user-agent') || '', upload);
    res.status(201).json({ success: true, data: prayer });
  })
);

// ── One prayer ──────────────────────────────────────────────────

/** Everything the person asking has sent. */
router.get(
  '/prayers/mine',
  authMiddleware,
  run(async (req, res) => {
    const { prayers, ...pagination } = await PrayerService.listMine(req.user.id, page(req.query, 50));
    res.json({ success: true, data: prayers, pagination });
  })
);

router.put(
  '/prayers/:prayerId/approve',
  authMiddleware,
  run(async (req, res) => {
    res.json({ success: true, data: await PrayerService.approvePrayer(req.params.prayerId, req.user.id) });
  })
);

router.put(
  '/prayers/:prayerId/reject',
  authMiddleware,
  run(async (req, res) => {
    res.json({ success: true, data: await PrayerService.rejectPrayer(req.params.prayerId, req.user.id, req.body?.reason) });
  })
);

router.post(
  '/prayers/:prayerId/report',
  authMiddleware,
  run(async (req, res) => {
    const { reason } = checked(validatePrayerReport, { reason: req.body?.reason });
    res.json({ success: true, data: await PrayerService.reportPrayer(req.params.prayerId, req.user.id, reason) });
  })
);

router.delete(
  '/prayers/:prayerId',
  authMiddleware,
  run(async (req, res) => {
    res.json({ success: true, data: await PrayerService.softDeletePrayer(req.params.prayerId, req.user.id) });
  })
);

// ── Staff ───────────────────────────────────────────────────────

router.get(
  '/admin/prayers/moderation-dashboard',
  staff(PERMISSIONS.CONTENT_MODERATION_VIEW),
  run(async (req, res) => {
    const { prayers, ...pagination } = await PrayerService.getAdminModerationQueue({ ...page(req.query, 100), status: req.query.status || 'flagged' });
    res.json({ success: true, data: prayers, pagination });
  })
);

module.exports = router;
