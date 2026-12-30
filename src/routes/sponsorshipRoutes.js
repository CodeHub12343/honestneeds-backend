/**
 * Sponsorship Routes
 * All routes are prefixed with /api/sponsorships (mounted in app.js)
 *
 * Public endpoints (no auth):
 *   POST   /create         — Create a sponsorship
 *   PATCH  /:id/onboard    — Complete onboarding
 *   GET    /public          — Public sponsor list
 *   GET    /:id            — Single sponsorship detail (public via high-entropy ID)
 *
 * Admin-only endpoints:
 *   GET    /admin           — All sponsorships + stats
 *   PATCH  /:id/admin-verify — Verify payment
 *   PATCH  /:id/complete-task — Mark task done
 *   PATCH  /:id/suspend     — Toggle suspend/active
 */

const express = require('express');
const SponsorshipController = require('../controllers/SponsorshipController');
const { authenticate, optionalAuthMiddleware } = require('../middleware/authMiddleware');
const { staff, PERMISSIONS } = require('../middleware/staff');

const router = express.Router();

// ═══════════════════════════════════════════════════════════════
// PUBLIC ENDPOINTS (no auth)
// ═══════════════════════════════════════════════════════════════

/**
 * GET /api/sponsorships/public
 * Returns active sponsors with safe public fields only
 */
router.get('/public', SponsorshipController.getPublicSponsors);

/**
 * POST /api/sponsorships/create
 * Create a new sponsorship after checkout.
 * Optional auth: if a logged-in user has a business profile, the sponsorship is
 * auto-linked to it (businessId) for BU-03 analytics / BU-04 CSR rollups. Guest
 * checkout still works without a token.
 */
router.post('/create', optionalAuthMiddleware, SponsorshipController.createSponsorship);

/**
 * PATCH /api/sponsorships/:id/onboard
 * Complete sponsor onboarding questionnaire
 */
router.patch('/:id/onboard', optionalAuthMiddleware, SponsorshipController.onboardSponsorship);

// ═══════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS (auth + admin role required)
// ═══════════════════════════════════════════════════════════════

/**
 * GET /api/sponsorships/admin
 * All sponsorships with stats (admin only)
 */
router.get('/admin', staff(PERMISSIONS.FINANCE_VIEW), SponsorshipController.getAdminSponsors);

/**
 * PATCH /api/sponsorships/:id/admin-verify
 * Admin verifies payment
 */
router.patch('/:id/admin-verify', staff(PERMISSIONS.FINANCE_ACT), SponsorshipController.adminVerifyPayment);

/**
 * PATCH /api/sponsorships/:id/complete-task
 * Admin marks a task as complete
 */
router.patch('/:id/complete-task', staff(PERMISSIONS.FINANCE_ACT), SponsorshipController.completeAdminTask);

/**
 * PATCH /api/sponsorships/:id/suspend
 * Admin toggles suspend/active
 */
router.patch('/:id/suspend', staff(PERMISSIONS.FINANCE_ACT), SponsorshipController.suspendSponsorship);

// ═══════════════════════════════════════════════════════════════
// PUBLIC SINGLE DETAIL ENDPOINT (must come after named routes)
// ═══════════════════════════════════════════════════════════════

/**
 * GET /api/sponsorships/:id
 * Single sponsorship detail
 */
router.get('/:id', optionalAuthMiddleware, SponsorshipController.getSponsorshipById);

// ═══════════════════════════════════════════════════════════════
// ERROR HANDLING
// ═══════════════════════════════════════════════════════════════

// Errors go to the shared handler in app.js, which answers with the right status.

module.exports = router;
