/**
 * Video routes — mounted at /api/videos by src/app.js.
 *
 * Rate limits deliberately coarse here: Cloudinary upload cost + moderation
 * cost combine to make video a high-blast-radius action. 10/day/user is a
 * floor; the admin can tighten per-user via feature flags later.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');

const { authMiddleware, optionalAuthMiddleware } = require('../middleware/authMiddleware');
const { staff, PERMISSIONS } = require('../middleware/staff');
const VideoController = require('../controllers/VideoController');

const router = express.Router();

const limited = (message) => ({ success: false, error: { code: 'RATE_LIMITED', message } });

// 10 uploads/day/user is enough for even the most prolific creator; a share
// burst goes to the share endpoints under /videos/:id/share (Phase 6).
const uploadLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => String(req.user && req.user.userId),
  standardHeaders: true,
  legacyHeaders: false,
  message: limited('You’ve uploaded 10 videos today. Please try again tomorrow.'),
  skipFailedRequests: true,
});

// Asking for an upload slot is cheap, and a failed upload needs a new one.
const signLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => String(req.user && req.user.userId),
  standardHeaders: true,
  legacyHeaders: false,
  message: limited('You’ve started a lot of uploads today. Please try again tomorrow.'),
});

/** One person counts once an hour for each video. Repeats are quietly ignored. */
const onceAnHour = () =>
  rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 1,
    keyGenerator: (req) => `${(req.user && req.user.userId) || req.ip}:${req.params.id}`,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, res) => res.status(204).end(),
  });

// Phase 6 share-to-earn — TASK-6.4. 20 shares/day/user is a hard cap on top
// of the per-user daily reward cap handled by VideoRewardService; the two
// cover different failure modes (abuse vs. legitimate burst).
const shareLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => String(req.user && req.user.userId),
  standardHeaders: true,
  legacyHeaders: false,
  message: limited('You’ve shared a lot of videos today. Please try again tomorrow.'),
});

// Authed reads — specific routes BEFORE :id to avoid being swallowed.
router.get('/rewards/mine', authMiddleware, VideoController.myRewards);
router.get('/rewards/offer', VideoController.rewardOffer);
router.get('/mine', authMiddleware, VideoController.mine);

// Public reads first — the /pending route lives under /admin/* so :id can't
// swallow it.
router.get('/', optionalAuthMiddleware, VideoController.list);
router.get('/:id', optionalAuthMiddleware, VideoController.get);
router.post('/:id/view', optionalAuthMiddleware, onceAnHour(), VideoController.count('view_count'));
router.post('/:id/shared', optionalAuthMiddleware, onceAnHour(), VideoController.count('share_count'));

// Authed writes.
router.post('/sign-upload', authMiddleware, signLimiter, VideoController.signUpload);
router.post('/', authMiddleware, uploadLimiter, VideoController.create);
router.post('/:id/share', authMiddleware, shareLimiter, VideoController.share);
router.delete('/:id', authMiddleware, VideoController.remove);

// Admin moderation.
router.get(
  '/admin/pending',
  staff(PERMISSIONS.CONTENT_MODERATION_VIEW),
  VideoController.listPending
);
router.post(
  '/admin/:id/moderate',
  staff(PERMISSIONS.CONTENT_MODERATION_ACT),
  VideoController.moderate
);

router.delete(
  '/admin/:id',
  staff(PERMISSIONS.CONTENT_MODERATION_ACT),
  VideoController.adminRemove
);

module.exports = router;
