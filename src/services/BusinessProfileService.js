/**
 * BusinessProfileService
 *
 * Owns the Business Features suite that hangs off a business profile:
 *  - BU-01 Business Profile Pages (CRUD, public profile)
 *  - BU-02 Business Directory (search/filter/paginate)
 *  - BU-03 Business Analytics Dashboard (aggregated activity)
 *  - BU-04 CSR Impact Reporting (structured report + CSV)
 *  - BU-05 Business Badge / Verification (submit + staff review + badge sync)
 *
 * Volunteer opportunities (BU-06) and giveaways (BU-07) have their own services
 * but feed this service's analytics/CSR aggregation.
 */

const BusinessProfile = require('../models/BusinessProfile');
const BusinessVerification = require('../models/BusinessVerification');
const VolunteerOpportunity = require('../models/VolunteerOpportunity');
const VolunteerApplication = require('../models/VolunteerApplication');
const BusinessGiveaway = require('../models/BusinessGiveaway');
const GiveawayClaim = require('../models/GiveawayClaim');
const Sponsorship = require('../models/Sponsorship');
const User = require('../models/User');
const NotificationDispatcher = require('./NotificationDispatcher');
const { lookFor, isOurPicture } = require('./businessAccess');
const { easternMidnight } = require('../config/monthlyDraw');
const { encryptField, maybeDecrypt } = require('../utils/fieldEncryption');
const { isOwnPaper, paperLink } = require('../utils/privatePapers');
const { countLook } = require('../utils/viewCounter');
const webAddress = require('../utils/webAddress');
const winstonLogger = require('../utils/winstonLogger');

class BusinessError extends Error {
  constructor(message, statusCode = 400, code = 'BUSINESS_ERROR') {
    super(message);
    this.name = 'BusinessError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Sponsorships that were paid for, whatever happened to them since. */
const PAID_SPONSORSHIP = ['pending_onboarding', 'active', 'suspended', 'expired'];
/** Giveaways people could enter. Drafts and cancelled ones gave nothing away. */
const RAN = ['active', 'drawing_complete', 'fulfilled'];
const KEEP_PAPERS_DAYS = 90;
const ANSWERS = {
  approve: { submission: 'approved', profile: 'verified', notice: 'business_verified' },
  reject: { submission: 'rejected', profile: 'rejected', notice: 'business_not_verified' },
  needs_more_info: { submission: 'needs_more_info', profile: 'pending', notice: 'business_papers_needed' },
};

class BusinessProfileService {
  // ── BU-01: Profile CRUD ───────────────────────────────────────

  /**
   * Create the business profile for a user (one per user).
   * @param {string} userId
   * @param {Object} data
   */
  static async createProfile(userId, data = {}) {
    const user = await User.findById(userId);
    if (!user || user.deleted_at) throw new BusinessError('We couldn’t find your account', 404, 'USER_NOT_FOUND');

    const existing = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (existing) {
      throw new BusinessError('You already have a business profile', 409, 'PROFILE_EXISTS');
    }

    const fields = tidy(data);
    let profile;
    try {
      profile = await BusinessProfile.create({ industry: 'other', ...fields, user_id: userId, contact_email: fields.contact_email || user.email || '' });
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.user_id) throw new BusinessError('You already have a business profile', 409, 'PROFILE_EXISTS');
      throw error;
    }

    winstonLogger.info('🏢 Business profile created', {
      userId: userId.toString(),
      businessId: profile._id.toString(),
    });

    return this.getOwnProfile(userId);
  }

  /**
   * Update mutable fields on the caller's own profile.
   * @param {string} userId
   * @param {Object} updates
   */
  static async updateProfile(userId, updates = {}) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');

    const fields = tidy(updates, profile);
    // The verified mark is for the name on the papers, so a new name needs a new check.
    const renamed = fields.business_name !== undefined && plainName(fields.business_name) !== plainName(profile.business_name);
    profile.set(fields);
    if (renamed && profile.is_verified) {
      profile.is_verified = false;
      profile.verified_at = null;
      profile.verification_status = 'unverified';
    }
    // Owners can hide their page, but only staff can lift a suspension.
    if (['active', 'hidden'].includes(updates.status) && profile.status !== 'suspended') profile.status = updates.status;
    await profile.save();
    return this.getOwnProfile(userId);
  }

  /**
   * Owner-scoped profile fetch (includes private-ish owner fields).
   * @param {string} userId
   */
  static async getOwnProfile(userId) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');
    const latestVerification = await BusinessVerification.findLatestForBusiness(profile._id);
    return {
      ...profile.getPublicProfile(),
      verification_status: profile.verification_status,
      suspended_reason: profile.status === 'suspended' ? profile.suspended_reason : null,
      contact_email: profile.contact_email,
      contact_phone: profile.contact_phone,
      status: profile.status,
      verification: latestVerification ? latestVerification.toJSON() : null,
    };
  }

  /**
   * A business's page, by its address or id. Only its owner can open a hidden one.
   */
  static async getPublicProfile(idOrSlug, req = null) {
    const query = /^[a-f\d]{24}$/i.test(idOrSlug) ? { _id: idOrSlug } : { slug: String(idOrSlug) };
    const profile = await BusinessProfile.findOne({ ...query, deleted_at: null });
    const isOwner = !!profile && !!req?.user && String(profile.user_id) === String(req.user.id);
    if (!profile || (profile.status !== 'active' && !isOwner)) {
      throw new BusinessError('We couldn’t find that business', 404, 'PROFILE_NOT_FOUND');
    }
    if (!isOwner && req && countLook(profile._id, req)) {
      BusinessProfile.updateOne({ _id: profile._id }, { $inc: { 'stats.profile_views': 1 } }).catch(() => {});
    }
    return profile.getPublicProfile();
  }

  // ── BU-02: Directory ─────────────────────────────────────────

  /**
   * Paginated, filterable directory of active business profiles.
   * @param {Object} opts - { q, industry, city, state, country, verifiedOnly, page, limit, sort }
   */
  static async listDirectory(opts = {}) {
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(opts.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const query = { deleted_at: null, status: 'active' };
    if (opts.industry) query.industry = opts.industry;
    if (opts.city) query['location.city'] = new RegExp(`^${escapeRegex(opts.city)}$`, 'i');
    if (opts.state) query['location.state'] = new RegExp(`^${escapeRegex(opts.state)}$`, 'i');
    if (opts.country) query['location.country'] = new RegExp(`^${escapeRegex(opts.country)}$`, 'i');
    if (opts.verifiedOnly === true || opts.verifiedOnly === 'true') query.is_verified = true;
    const words = lookFor(opts.q, ['business_name', 'tagline', 'description', 'location.city']);
    if (words.length) query.$and = words;

    // Verified businesses first, then newest.
    const sort = { is_verified: -1, created_at: -1, _id: -1 };

    const [docs, total] = await Promise.all([
      BusinessProfile.find(query).sort(sort).skip(skip).limit(limit),
      BusinessProfile.countDocuments(query),
    ]);

    return {
      businesses: docs.map((d) => d.getPublicProfile()),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ── BU-03: Analytics dashboard ───────────────────────────────

  /**
   * Aggregated activity metrics for the owning business.
   * @param {string} userId
   */
  static async getAnalytics(userId) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');

    const businessId = profile._id;

    const [sponsorshipAgg, opportunityAgg, applicationAgg, giveawayAgg, sent] = await Promise.all([
      // Sponsorships link via businessId (primary) or the owning user
      // (Sponsorship.userId) for records created before the businessId link.
      Sponsorship.aggregate([
        {
          $match: {
            $or: [{ businessId }, { userId: profile.user_id }],
            status: { $in: PAID_SPONSORSHIP },
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            gross: { $sum: '$grossAmount' },
            net: { $sum: '$netAmount' },
          },
        },
      ]),
      VolunteerOpportunity.aggregate([
        { $match: { business_id: businessId, deleted_at: null } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      VolunteerApplication.aggregate([
        { $match: { business_id: businessId } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            hours: { $sum: '$hours_logged' },
          },
        },
      ]),
      BusinessGiveaway.aggregate([
        { $match: { business_id: businessId, deleted_at: null, status: { $in: RAN } } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            entries: { $sum: '$entries_count' },
          },
        },
      ]),
      GiveawayClaim.sentBy(businessId),
    ]);

    const sponsorship = sponsorshipAgg[0] || { count: 0, gross: 0, net: 0 };
    const giveaway = giveawayAgg[0] || { count: 0, entries: 0 };

    // Sponsorship amounts are stored in dollars; giveaway values in cents.
    // Normalise sponsorship to cents so all monetary outputs share one unit.
    const sponsorshipGrossCents = Math.round((sponsorship.gross || 0) * 100);
    const sponsorshipNetCents = Math.round((sponsorship.net || 0) * 100);

    const opportunitiesByStatus = opportunityAgg.reduce((acc, r) => {
      acc[r._id] = r.count;
      return acc;
    }, {});
    const applicationsByStatus = applicationAgg.reduce((acc, r) => {
      acc[r._id] = r.count;
      return acc;
    }, {});
    const totalVolunteerHours = applicationAgg.reduce((sum, r) => sum + (r.hours || 0), 0);

    return {
      business: { id: businessId.toString(), business_name: profile.business_name, is_verified: profile.is_verified },
      sponsorship: {
        count: sponsorship.count,
        gross_cents: sponsorshipGrossCents,
        net_cents: sponsorshipNetCents,
      },
      volunteer: {
        opportunities_posted: opportunityAgg.reduce((s, r) => s + r.count, 0),
        opportunities_by_status: opportunitiesByStatus,
        applications_total: applicationAgg.reduce((s, r) => s + r.count, 0),
        applications_by_status: applicationsByStatus,
        total_hours_logged: totalVolunteerHours,
      },
      giveaways: {
        count: giveaway.count,
        total_entries: giveaway.entries,
        prizes_sent: sent.count,
        total_value_cents: sent.value,
      },
      profile_views: profile.stats?.profile_views || 0,
    };
  }

  // ── BU-04: CSR Impact Reporting ──────────────────────────────

  /**
   * Build a structured CSR impact report for a period.
   * @param {string} userId
   * @param {Object} opts - { from?, to? } ISO dates
   */
  static async generateCsrReport(userId, opts = {}) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');

    // No dates means everything. The last day counts in full.
    const from = opts.from ? dayStart(opts.from) : null;
    const to = opts.to ? dayStart(opts.to, 1) : new Date();
    if ((opts.from && !from) || !to || (from && from >= to)) throw new BusinessError('Check those dates', 400, 'INVALID_DATE_RANGE');

    const businessId = profile._id;
    const during = { ...(from && { $gte: from }), $lt: to };

    const [sponsorshipAgg, giveawayAgg, applicationAgg, sent] = await Promise.all([
      Sponsorship.aggregate([
        { $match: { $or: [{ businessId }, { userId: profile.user_id }], status: { $in: PAID_SPONSORSHIP } } },
        // Older ones don't say when they were paid
        { $set: { at: { $ifNull: ['$paidAt', '$createdAt'] } } },
        { $match: { at: during } },
        { $group: { _id: null, count: { $sum: 1 }, gross: { $sum: '$grossAmount' } } },
      ]),
      BusinessGiveaway.aggregate([
        { $match: { business_id: businessId, deleted_at: null, status: { $in: RAN }, created_at: during } },
        { $group: { _id: null, count: { $sum: 1 }, entries: { $sum: '$entries_count' } } },
      ]),
      VolunteerApplication.aggregate([
        { $match: { business_id: businessId, status: { $in: ['accepted', 'completed'] }, status_changed_at: during } },
        { $group: { _id: null, people: { $addToSet: '$volunteer_id' }, hours: { $sum: '$hours_logged' } } },
        { $project: { volunteers: { $size: '$people' }, hours: 1 } },
      ]),
      GiveawayClaim.sentBy(businessId, during),
    ]);

    const sponsorship = sponsorshipAgg[0] || { count: 0, gross: 0 };
    const giveaway = giveawayAgg[0] || { count: 0, entries: 0 };
    const application = applicationAgg[0] || { volunteers: 0, hours: 0 };

    // Sponsorship amounts are dollars; giveaway values are cents. Normalise to
    // cents before combining.
    const sponsorshipCents = Math.round((sponsorship.gross || 0) * 100);
    const totalContributionCents = sponsorshipCents + sent.value;

    return {
      business: {
        id: businessId.toString(),
        business_name: profile.business_name,
        is_verified: profile.is_verified,
        mission_statement: profile.mission_statement,
      },
      period: { from: opts.from || null, to: opts.to || to.toISOString().slice(0, 10) },
      generated_at: new Date().toISOString(),
      summary: {
        total_contribution_cents: totalContributionCents,
        total_contribution_formatted: usd(totalContributionCents),
        campaigns_sponsored: sponsorship.count,
        sponsorship_cents: sponsorshipCents,
        giveaways_donated: giveaway.count,
        prizes_sent: sent.count,
        giveaway_value_cents: sent.value,
        giveaway_entrants_reached: giveaway.entries,
        volunteers_engaged: application.volunteers,
        volunteer_hours_enabled: application.hours,
      },
    };
  }

  /**
   * Serialize a CSR report to CSV (BU-04 export). No external PDF/report
   * dependency exists in the codebase, so CSV is the supported export format.
   * @param {Object} report - output of generateCsrReport
   * @returns {string} CSV text
   */
  static csrReportToCsv(report) {
    const s = report.summary;
    const rows = [
      ['What', 'Total'],
      ['Business', report.business.business_name],
      ['Verified by Honest Need', report.business.is_verified ? 'Yes' : 'No'],
      ['From', report.period.from || 'The start'],
      ['To', report.period.to],
      ['Given in all', s.total_contribution_formatted],
      ['Sponsorships', s.campaigns_sponsored],
      ['Given in sponsorships', usd(s.sponsorship_cents)],
      ['Giveaways', s.giveaways_donated],
      ['Prizes sent', s.prizes_sent],
      ['Worth of the prizes sent', usd(s.giveaway_value_cents)],
      ['People who entered', s.giveaway_entrants_reached],
      ['Volunteers', s.volunteers_engaged],
      ['Volunteer hours', s.volunteer_hours_enabled],
    ];
    return `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}`;
  }

  // ── BU-05: Verification ──────────────────────────────────────

  /**
   * Submit business verification documents for staff review.
   * @param {string} userId
   * @param {Object} data - { legal_business_name, registration_number?, tax_id?, documents: [{document_type,url,public_id}] }
   */
  static async submitVerification(userId, data = {}) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');

    if (profile.status === 'suspended') throw new BusinessError('Your business page is switched off, so we can’t check it', 403, 'BUSINESS_SUSPENDED');
    if (!data.documents.every((d) => isOwnPaper(userId, d.public_id))) {
      throw new BusinessError('Add your papers again. Something went wrong with the upload', 400, 'INVALID_PAPERS');
    }
    if (profile.verification_status === 'verified') {
      throw new BusinessError('Your business is already verified', 409, 'ALREADY_VERIFIED');
    }
    const pending = await BusinessVerification.findOne({ business_id: profile._id, status: 'pending' });
    if (pending) {
      throw new BusinessError('We’re already checking your papers', 409, 'ALREADY_PENDING');
    }

    const details = {
      legal_business_name: data.legal_business_name.trim(),
      registration_number: data.registration_number?.trim() || null,
      ...(data.tax_id?.trim() && { tax_id: encryptField(data.tax_id.trim()) }),
      status: 'pending',
      submitted_at: new Date(),
      purge_after: null,
    };
    const papers = data.documents.map((d) => ({ document_type: d.document_type, public_id: d.public_id, format: /^[a-z\d]{2,5}$/.test(d.format) ? d.format : 'jpg' }));
    // When staff asked for more, the new papers join the ones they already have.
    const submission =
      (await BusinessVerification.findOneAndUpdate(
        { business_id: profile._id, status: 'needs_more_info' },
        { $set: details, $push: { documents: { $each: papers } } },
        { new: true, sort: { submitted_at: -1 } }
      )) || (await BusinessVerification.create({ business_id: profile._id, user_id: userId, ...details, documents: papers }));

    profile.verification_status = 'pending';
    await profile.save();

    winstonLogger.info('🏢 Business verification submitted', {
      businessId: profile._id.toString(),
      submissionId: submission._id.toString(),
    });

    return submission.toJSON();
  }

  /**
   * Staff review of a business verification submission (BU-05).
   * @param {Object} params - { submissionId, reviewerId, decision, notes?, rejectionReason? }
   */
  static async reviewVerification({ submissionId, reviewerId, decision, notes = null, rejectionReason = null }) {
    const answer = ANSWERS[decision];
    if (!answer) throw new BusinessError('Choose what to do with these papers', 400, 'INVALID_DECISION');
    const found = await BusinessVerification.findById(submissionId).select('business_id').lean();
    const profile = found && (await BusinessProfile.findOne({ _id: found.business_id, deleted_at: null }));
    if (!profile) throw new BusinessError('That check no longer exists', 404, 'SUBMISSION_NOT_FOUND');
    if (String(profile.user_id) === String(reviewerId)) throw new BusinessError('Someone else on the team needs to check your own business', 403, 'OWN_BUSINESS');

    const submission = await BusinessVerification.findOneAndUpdate(
      { _id: submissionId, status: { $in: decision === 'needs_more_info' ? ['pending'] : ['pending', 'needs_more_info'] } },
      {
        $set: {
          status: answer.submission,
          reviewer_id: reviewerId,
          review_notes: notes,
          rejection_reason: decision === 'reject' ? rejectionReason : null,
          reviewed_at: new Date(),
          purge_after: decision === 'needs_more_info' ? null : new Date(Date.now() + KEEP_PAPERS_DAYS * 24 * 60 * 60 * 1000),
        },
      },
      { new: true }
    );
    if (!submission) throw new BusinessError('Someone has already answered this one', 409, 'ALREADY_REVIEWED');

    await BusinessProfile.updateOne(
      { _id: profile._id },
      { $set: { verification_status: answer.profile, is_verified: decision === 'approve', verified_at: decision === 'approve' ? new Date() : null } }
    );

    winstonLogger.info('🏢 Business verification reviewed', {
      submissionId: submission._id.toString(),
      decision,
      reviewerId: reviewerId?.toString(),
    });
    NotificationDispatcher.notify({
      userId: profile.user_id,
      type: answer.notice,
      data: { business_name: profile.business_name, reason: (decision === 'reject' ? rejectionReason : notes) || undefined },
    });

    return submission.toJSON();
  }

  /**
   * Paginated business-verification review queue (staff).
   * @param {Object} [opts]
   * @param {number} [opts.page]
   * @param {number} [opts.limit]
   * @param {string} [opts.status] One of pending|approved|rejected|needs_more_info,
   *   or 'all' for the full history. Defaults to 'pending'.
   */
  static async listVerificationQueue({ page = 1, limit = 20, status = 'pending' } = {}) {
    const skip = (page - 1) * limit;
    const ALLOWED = ['pending', 'approved', 'rejected', 'needs_more_info'];
    const filter = status && status !== 'all' && ALLOWED.includes(status) ? { status } : {};
    // Pending queue is FIFO (oldest first); history shows most recent first.
    const sort = filter.status === 'pending' ? { submitted_at: 1 } : { submitted_at: -1 };
    const [submissions, total] = await Promise.all([
      BusinessVerification.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .populate('business_id', 'business_name slug industry status')
        .populate('user_id', 'display_name username email')
        .lean(),
      BusinessVerification.countDocuments(filter),
    ]);
    return {
      submissions: submissions.map((x) => ({
        ...x,
        tax_id: x.tax_id ? maybeDecrypt(x.tax_id) : null,
        documents: x.documents.map((d) => ({ document_type: d.document_type, format: d.format, url: d.public_id && d.format ? paperLink(d.public_id, d.format) : d.url })),
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Admin: suspend or reinstate a business profile.
   * @param {string} businessId
   * @param {boolean} suspend
   * @param {string} [reason]
   */
  static async setSuspension(businessId, suspend, reason = null) {
    const profile = await BusinessProfile.findById(businessId);
    if (!profile || profile.deleted_at) throw new BusinessError('You don’t have a business page yet', 404, 'PROFILE_NOT_FOUND');
    if (suspend === (profile.status === 'suspended')) return { id: String(profile._id), status: profile.status };
    if (suspend) {
      profile.status_before_suspension = profile.status;
      profile.status = 'suspended';
      profile.suspended_reason = reason;
    } else {
      // A page its owner had hidden stays hidden.
      profile.status = profile.status_before_suspension || 'active';
      profile.status_before_suspension = null;
      profile.suspended_reason = null;
    }
    await profile.save();
    NotificationDispatcher.notify({
      userId: profile.user_id,
      type: suspend ? 'business_suspended' : 'business_restored',
      data: { business_name: profile.business_name, reason: suspend ? reason || undefined : undefined },
    });
    return { id: String(profile._id), status: profile.status };
  }
}

// ── helpers ──
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A cell that starts like a formula is kept as plain words, so a spreadsheet won't run it. */
function csvCell(value) {
  const typed = value === null || value === undefined ? '' : String(value);
  const str = /^[=+\-@\t\r]/.test(typed) ? `'${typed}` : typed;
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

const usd = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const plainName = (name) => String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Midnight in New York on a day written 2026-01-31, or some days after it. */
function dayStart(text, later = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text).slice(0, 10));
  return m && !Number.isNaN(Date.parse(m[0])) ? easternMidnight(+m[1], +m[2] - 1, +m[3] + later) : null;
}

const WORDS = { business_name: 120, tagline: 160, description: 5000, mission_statement: 2000, contact_email: 254, contact_phone: 40 };
const PLACE = ['city', 'state', 'country'];
const SOCIAL = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', twitter: 'X' };

/** The parts of a request that an owner may change, checked and trimmed. */
function tidy(data, now = null) {
  const out = {};
  for (const [key, max] of Object.entries(WORDS)) {
    if (data[key] === undefined) continue;
    out[key] = String(data[key] ?? '').trim();
    if (out[key].length > max) throw new BusinessError(`Keep each answer shorter. One of them is over ${max} letters`, 400, 'TOO_LONG');
  }
  if (out.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.contact_email)) throw new BusinessError('That doesn’t look like an email address', 400, 'EMAIL_INVALID');
  if (data.industry) out.industry = data.industry;
  for (const kind of ['logo', 'banner']) {
    const url = data[`${kind}_url`];
    if (url === undefined || url === now?.[`${kind}_url`]) continue;
    if (url && !isOurPicture(url)) throw new BusinessError('Add that picture again. Something went wrong with the upload', 400, 'INVALID_PICTURE');
    out[`${kind}_url`] = url || '';
    out[`${kind}_public_id`] = url ? String(data[`${kind}_public_id`] || '').slice(0, 200) : '';
  }
  if (data.website_url !== undefined) {
    out.website_url = webAddress(data.website_url);
    if (out.website_url === null) throw new BusinessError('Check your website’s address', 400, 'INVALID_WEBSITE');
  }
  for (const [key, name] of Object.entries(SOCIAL)) {
    if (data.social_links?.[key] === undefined) continue;
    const url = webAddress(data.social_links[key]);
    if (url === null) throw new BusinessError(`Check your ${name} address`, 400, 'INVALID_SOCIAL');
    out[`social_links.${key}`] = url;
  }
  for (const key of PLACE) {
    if (data.location?.[key] !== undefined) out[`location.${key}`] = String(data.location[key] ?? '').trim().slice(0, 100);
  }
  return out;
}

module.exports = BusinessProfileService;
module.exports.BusinessError = BusinessError;
