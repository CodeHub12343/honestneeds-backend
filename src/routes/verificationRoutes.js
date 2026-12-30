/**
 * Verification Routes
 * Trust & Verification (Profile Level 2): phone OTP, email sync, ID+ identity
 * submission + asset upload, status, and the staff review queue.
 *
 * Mounted at: /api/verification
 */

const express = require('express');
const verificationController = require('../controllers/VerificationController');
const personaController = require('../controllers/PersonaController');
const { authMiddleware } = require('../middleware/authMiddleware');
const { staff, PERMISSIONS } = require('../middleware/staff');
const { createUploadMiddleware } = require('../middleware/uploadMiddleware');

const limits = require('../middleware/accountLimits');

const router = express.Router();

// Identity documents/selfies go to a dedicated (private) folder.
const identityUpload = createUploadMiddleware({
  folder: 'honestneed/identity',
  maxFileSize: 10 * 1024 * 1024, // 10MB
});

// ── Authenticated user endpoints ──────────────────────────────────────
router.get('/status', authMiddleware, verificationController.getStatus);

router.post('/phone/send', authMiddleware, limits.codes, verificationController.sendPhoneCode);
router.post('/phone/verify', authMiddleware, verificationController.verifyPhone);

router.post('/email/send', authMiddleware, limits.codes, verificationController.sendEmail);
// No login needed: the link may be opened on another device
router.post('/email/confirm', limits.linkCheck, verificationController.confirmEmail);

router.post('/identity/upload', authMiddleware, identityUpload, verificationController.uploadIdentityAsset);
router.post('/identity', authMiddleware, verificationController.submitIdentity);

// Persona-hosted identity flow (Phase 2 — behind feature flag persona_identity_v1).
router.post('/persona/start', authMiddleware, personaController.start);
router.get('/persona/me', authMiddleware, personaController.getMine);

// ── Staff / Admin endpoints ───────────────────────────────────────────
// requireAdmin is [authenticate, authorize(['admin'])]
router.get('/admin/queue', staff(PERMISSIONS.VERIFICATION_VIEW), verificationController.listQueue);
router.post('/admin/:submissionId/review', staff(PERMISSIONS.VERIFICATION_ACT), verificationController.reviewIdentity);
router.get('/admin/:submissionId/persona-report', staff(PERMISSIONS.VERIFICATION_VIEW), verificationController.getPersonaReportLink);
router.post('/admin/:userId/org-badge', staff(PERMISSIONS.VERIFICATION_ACT), verificationController.setOrgBadge);

module.exports = router;
