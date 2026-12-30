/**
 * User-facing support routes — /api/support/*.
 * Staff-facing routes are mounted under /api/admin/support/* in
 * src/routes/admin/index.js.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');

const { authMiddleware } = require('../middleware/authMiddleware');
const SupportController = require('../controllers/SupportController');

const router = express.Router();

// Stops anyone opening a flood of conversations.
const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  standardHeaders: true,
  legacyHeaders: false,
});

const replyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  standardHeaders: true,
  legacyHeaders: false,
});

router.param('id', (req, res, next, id) =>
  /^[a-f\d]{24}$/i.test(id) ? next() : res.status(404).json({ success: false, error: { code: 'TICKET_NOT_FOUND', message: 'We couldn’t find that conversation' } })
);

router.get('/tickets', authMiddleware, SupportController.listMine);
router.post('/tickets', authMiddleware, createLimiter, SupportController.createTicket);
router.get('/tickets/:id', authMiddleware, SupportController.getMine);
router.post('/tickets/:id/messages', authMiddleware, replyLimiter, SupportController.reply);

module.exports = router;
