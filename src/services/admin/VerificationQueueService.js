/**
 * VerificationQueueService (AD-05 ID+ Verification Queue)
 * -------------------------------------------------------------------------
 * Staff review of identity verification submissions (KYC). Reviewers can see
 * the private document/selfie asset URLs (which are stripped from normal API
 * responses) by using lean reads here. Approving/rejecting syncs the User's
 * trust badges and identity tier.
 *
 * NOTE: asset URLs are sensitive. They are only returned to admins holding the
 * verification:view permission and every access is audited.
 */

const IdentityVerification = require('../../models/IdentityVerification');
const VerificationService = require('../VerificationService');
const AuditService = require('./AuditService');


class VerificationQueueService {
  /**
   * Queue of submissions awaiting review.
   * @param {Object} opts { status, page, limit }
   */
  static async getQueue({ status = 'pending', page = 1, limit = 20 } = {}) {
    const skip = (page - 1) * limit;
    const filter = {};
    if (status && status !== 'all') filter.status = status;

    // lean() returns plain objects (no toJSON stripping); we project OUT the
    // raw asset URLs for the list view to limit exposure — full assets are
    // only returned in getSubmission().
    const [items, total] = await Promise.all([
      IdentityVerification.find(filter)
        .select('-document_front_url -document_back_url -selfie_url -document_front_public_id -document_back_public_id -selfie_public_id')
        .sort({ submitted_at: 1 })
        .skip(skip)
        .limit(limit)
        .populate('user_id', 'display_name email verified trust_score created_at')
        .lean(),
      IdentityVerification.countDocuments(filter),
    ]);

    return { submissions: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 } };
  }

  /**
   * Full submission detail INCLUDING private asset URLs (for review only).
   */
  static async getSubmission(submissionId, { adminId, req } = {}) {
    const submission = await IdentityVerification.findById(submissionId)
      .populate('user_id', 'display_name email verified trust_score verification_badges')
      .lean();
    if (!submission) {
      const err = new Error('Verification submission not found');
      err.statusCode = 404;
      err.code = 'SUBMISSION_NOT_FOUND';
      throw err;
    }

    await AuditService.record({
      adminId,
      action: 'verification.viewed',
      entityType: 'IdentityVerification',
      entityId: submission._id,
      description: 'Viewed identity verification assets',
      req,
    });

    return submission;
  }

  /**
   * Approve a submission: marks approved, sets reviewer, syncs user trust state,
   * and schedules asset purge.
   */
  static async approve(submissionId, { adminId, notes, tier, req } = {}) {
    return this.decide(submissionId, 'approve', { adminId, notes, tier, req, action: 'verification.approved', said: 'Identity verification approved' });
  }

  /**
   * Reject a submission with a required reason.
   */
  static async reject(submissionId, { adminId, reason, req } = {}) {
    if (!reason) {
      const err = new Error('A rejection reason is required');
      err.statusCode = 400;
      err.code = 'REASON_REQUIRED';
      throw err;
    }
    return this.decide(submissionId, 'reject', { adminId, reason, req, action: 'verification.rejected', said: `Identity verification rejected: ${reason}` });
  }

  /**
   * Request more info from the applicant.
   */
  static async requestMoreInfo(submissionId, { adminId, notes, req } = {}) {
    return this.decide(submissionId, 'needs_more_info', { adminId, notes, req, action: 'verification.needs_more_info', said: 'Requested more info for identity verification' });
  }

  /** One set of rules for every decision, plus a line in the staff log. */
  static async decide(submissionId, decision, { adminId, notes = null, reason = null, tier = null, req, action, said }) {
    const before = await IdentityVerification.findById(submissionId).select('status').lean();
    const submission = await VerificationService.reviewIdentity({ submissionId, reviewerId: adminId, decision, notes, rejectionReason: reason, tier });
    await AuditService.record({
      adminId,
      action,
      entityType: 'IdentityVerification',
      entityId: submission._id,
      description: said,
      changes: { before: { status: before.status }, after: { status: submission.status } },
      metadata: { notes, reason, tier: submission.tier },
      req,
    });
    return submission;
  }
}

module.exports = VerificationQueueService;
