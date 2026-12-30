const express = require('express');
const rateLimit = require('express-rate-limit');
const { authMiddleware } = require('../middleware/authMiddleware');
const ReportService = require('../services/ReportService');

const router = express.Router();

const limiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user.id),
  message: { success: false, message: 'That’s a lot of reports at once. Try again in an hour' },
});

/** POST /api/reports { kind: campaign|post|comment|video, id, reason, details? } */
router.post('/', authMiddleware, limiter, async (req, res, next) => {
  try {
    const { kind, id, reason, details } = req.body || {};
    const data = await ReportService.file({ reporterId: req.user.id, kind, id, reason, details });
    res.status(data.already_reported ? 200 : 201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
