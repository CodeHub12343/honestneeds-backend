/**
 * VolunteerOpportunityService (BU-06)
 *
 * Businesses post volunteer opportunities; volunteers browse and apply.
 * Keeps the BusinessProfile.stats.opportunities_posted counter and the
 * opportunity.applications_count / slots_filled in sync.
 */

const VolunteerOpportunity = require('../models/VolunteerOpportunity');
const VolunteerApplication = require('../models/VolunteerApplication');
const BusinessProfile = require('../models/BusinessProfile');
const User = require('../models/User');
const NotificationDispatcher = require('./NotificationDispatcher');
const { outOfSight, isInSight, lookFor } = require('./businessAccess');
const winstonLogger = require('../utils/winstonLogger');

class OpportunityError extends Error {
  constructor(message, statusCode = 400, code = 'OPPORTUNITY_ERROR') {
    super(message);
    this.name = 'OpportunityError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

class VolunteerOpportunityService {
  /**
   * Resolve the caller's business profile or throw.
   * @private
   */
  static async _requireOwnBusiness(userId, evenSuspended = false) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new OpportunityError('Set up your business page first', 403, 'NO_BUSINESS_PROFILE');
    if (profile.status === 'suspended' && !evenSuspended) throw new OpportunityError('Your business page is switched off', 403, 'BUSINESS_SUSPENDED');
    return profile;
  }

  /**
   * Best-effort display name for a user id.
   * @private
   */
  static async _userName(userId, fallback = 'A volunteer') {
    try {
      const user = await User.findById(userId).select('display_name username').lean();
      return user?.display_name || user?.username || fallback;
    } catch {
      return fallback;
    }
  }

  // ── Business-side ────────────────────────────────────────────

  static async create(userId, data = {}) {
    const profile = await this._requireOwnBusiness(userId);

    this._checkDates(data.start_date, data.end_date, true);
    const opportunity = await VolunteerOpportunity.create({
      business_id: profile._id,
      posted_by: userId,
      title: data.title.trim(),
      description: data.description.trim(),
      category: data.category,
      skills_required: Array.isArray(data.skills_required) ? data.skills_required.slice(0, 15) : [],
      is_remote: !!data.is_remote,
      location: data.location || {},
      time_commitment: data.time_commitment || {},
      slots_available: data.slots_available || 1,
      start_date: data.start_date || null,
      end_date: data.end_date || null,
      status: 'open',
    });

    await BusinessProfile.updateOne({ _id: profile._id }, { $inc: { 'stats.opportunities_posted': 1 } });

    winstonLogger.info('🤝 Volunteer opportunity created', {
      businessId: profile._id.toString(),
      opportunityId: opportunity._id.toString(),
    });

    return opportunity.getPublicView();
  }

  static async update(userId, opportunityId, updates = {}) {
    const opportunity = await this._loadOwned(userId, opportunityId);

    const ALLOWED = [
      'title', 'description', 'category', 'skills_required', 'is_remote', 'location',
      'time_commitment', 'slots_available', 'start_date', 'end_date',
    ];
    const places = updates.slots_available;
    if (places !== undefined && (!Number.isInteger(places) || places < Math.max(1, opportunity.slots_filled))) {
      throw new OpportunityError(
        opportunity.slots_filled ? `${opportunity.slots_filled} of the places are already taken, so you can’t go below that` : 'Enter 1 place or more',
        400,
        'INVALID_PLACES'
      );
    }
    const sameEnd = String(updates.end_date || '').slice(0, 10) === (opportunity.end_date?.toISOString().slice(0, 10) ?? '');
    this._checkDates(
      updates.start_date === undefined ? opportunity.start_date : updates.start_date,
      updates.end_date === undefined ? opportunity.end_date : updates.end_date,
      updates.end_date !== undefined && !sameEnd
    );
    for (const key of ALLOWED) {
      if (updates[key] !== undefined) opportunity[key] = typeof updates[key] === 'string' ? updates[key].trim() : updates[key];
    }
    // A job that closed because it was full opens again when places are added.
    const full = opportunity.slots_filled >= opportunity.slots_available;
    if (opportunity.status === 'closed' && opportunity.filled && !full) {
      opportunity.status = 'open';
      opportunity.filled = false;
    } else if (opportunity.status === 'open' && full) {
      opportunity.status = 'closed';
      opportunity.filled = true;
    }
    await opportunity.save();
    return opportunity.getPublicView();
  }

  /** @private `future`: the last day is new, so it can't already have gone. */
  static _checkDates(start, end, future) {
    if (!end) return;
    const last = new Date(end);
    if (start && last < new Date(start)) throw new OpportunityError('The last day needs to be after the first', 400, 'INVALID_DATES');
    if (future && new VolunteerOpportunity({ end_date: last }).isOver()) throw new OpportunityError('Choose a last day that hasn’t passed', 400, 'INVALID_DATES');
  }

  static async close(userId, opportunityId) {
    const opportunity = await this._loadOwned(userId, opportunityId, true);
    opportunity.status = 'closed';
    opportunity.filled = false;
    await opportunity.save();
    return opportunity.getPublicView();
  }

  /**
   * Business reviews an application (accept/reject). On accept, fills a slot.
   * @param {string} userId
   * @param {string} applicationId
   * @param {'accept'|'reject'} decision
   * @param {string} [note]
   */
  static async reviewApplication(userId, applicationId, decision, note = null) {
    const profile = await this._requireOwnBusiness(userId);

    const application = await VolunteerApplication.findById(applicationId);
    if (!application) throw new OpportunityError('We couldn’t find that application', 404, 'APPLICATION_NOT_FOUND');
    if (application.business_id.toString() !== profile._id.toString()) {
      throw new OpportunityError('That application is for another business', 403, 'FORBIDDEN');
    }
    if (application.status !== 'pending') {
      throw new OpportunityError('You’ve already answered this application', 409, 'ALREADY_REVIEWED');
    }

    const opportunity = await VolunteerOpportunity.findById(application.opportunity_id);

    if (!['accept', 'reject'].includes(decision)) throw new OpportunityError('Choose yes or no', 400, 'INVALID_DECISION');
    const saidYes = decision === 'accept';
    if (saidYes && !(await User.exists({ _id: application.volunteer_id, deleted_at: null, blocked: { $ne: true } }))) {
      throw new OpportunityError('This person has closed their account', 409, 'PERSON_GONE');
    }

    // Take a place first, in one step, so two people can't be given the last one.
    if (saidYes) {
      const place = await VolunteerOpportunity.findOneAndUpdate(
        { _id: application.opportunity_id, deleted_at: null, $expr: { $lt: ['$slots_filled', '$slots_available'] } },
        { $inc: { slots_filled: 1 } },
        { new: true }
      );
      if (!place) throw new OpportunityError('Every place has been taken', 409, 'NO_SLOTS');
    }
    const answered = await VolunteerApplication.findOneAndUpdate(
      { _id: applicationId, status: 'pending' },
      { $set: { status: saidYes ? 'accepted' : 'rejected', decision_note: note, status_changed_at: new Date() } },
      { new: true, runValidators: true }
    );
    if (!answered) {
      if (saidYes) await VolunteerOpportunity.updateOne({ _id: application.opportunity_id }, { $inc: { slots_filled: -1 } });
      throw new OpportunityError('You’ve already answered this application', 409, 'ALREADY_REVIEWED');
    }
    if (saidYes) {
      await VolunteerOpportunity.updateOne(
        { _id: application.opportunity_id, status: 'open', $expr: { $gte: ['$slots_filled', '$slots_available'] } },
        { $set: { status: 'closed', filled: true } }
      );
    }

    if (decision === 'accept') {
      await this._openApplicationConversation({
        businessUserId: userId,
        volunteerUserId: application.volunteer_id,
        opportunityTitle: opportunity?.title || 'the opportunity',
      });
    }

    // Notify the volunteer of the decision (best-effort).
    NotificationDispatcher.notify({
      userId: application.volunteer_id,
      type: decision === 'accept' ? 'opportunity_application_accepted' : 'opportunity_application_rejected',
      data: {
        opportunity_id: application.opportunity_id,
        opportunity_title: opportunity?.title,
        business_name: profile.business_name,
        reason: decision === 'reject' ? note || undefined : undefined,
      },
    });

    return answered.toObject();
  }

  /**
   * Open (or reuse) the 1:1 messaging thread between the business owner and the
   * volunteer once their application is accepted, and drop in a system message
   * so the thread surfaces in both inboxes immediately. Best-effort: messaging
   * failures never block the acceptance.
   * @private
   */
  static async _openApplicationConversation({ businessUserId, volunteerUserId, opportunityTitle }) {
    try {
      if (!businessUserId || !volunteerUserId) return;
      if (businessUserId.toString() === volunteerUserId.toString()) return;

      const MessagingService = require('./MessagingService');
      const { conversation, created } = await MessagingService.getOrCreateConversation({
        initiatorId: businessUserId,
        recipientId: volunteerUserId,
        contextType: 'volunteer',
        subject: opportunityTitle,
      });

      if (created) {
        await MessagingService.sendMessage({
          conversation,
          senderId: businessUserId,
          body: `Your application for "${opportunityTitle}" was accepted. You can coordinate the details here.`,
          isSystem: true,
        });
      }
    } catch (err) {
      winstonLogger.warn('Failed to open application conversation', {
        volunteerUserId: volunteerUserId?.toString(),
        error: err.message,
      });
    }
  }

  /** The business has confirmed the time, so it counts toward the volunteer's level. */
  static async _creditHours(userId, application, hours) {
    const VolunteerProfile = require('../models/VolunteerProfile');
    const profile = hours >= 0.25 && (await VolunteerProfile.findByUserId(application.volunteer_id));
    if (!profile) return;
    const VolunteerProgramService = require('./VolunteerProgramService');
    const { VOLUNTEER_XP } = require('../config/volunteerProgram');
    await require('../models/VolunteerHourLog').create({
      volunteer_id: application.volunteer_id,
      volunteer_profile_id: profile._id,
      source: 'opportunity',
      whole_job: true,
      opportunity_id: application.opportunity_id,
      business_id: application.business_id,
      hours,
      activity_date: new Date(),
      status: 'verified',
      verified_by: userId,
      verified_at: new Date(),
      verifier_role: 'business',
    });
    await VolunteerProgramService.credit(profile._id, { hours, xp: Math.round(hours * VOLUNTEER_XP.per_verified_hour) });
  }

  /**
   * Business marks an accepted application complete and logs hours.
   */
  static async completeApplication(userId, applicationId, hours = 0) {
    const profile = await this._requireOwnBusiness(userId, true);
    const application = await VolunteerApplication.findById(applicationId);
    if (!application || application.business_id.toString() !== profile._id.toString()) {
      throw new OpportunityError('We couldn’t find that application', 404, 'APPLICATION_NOT_FOUND');
    }
    const given = Number(hours) || 0;
    if (given < 0 || given > 300) throw new OpportunityError('Enter up to 300 hours', 400, 'INVALID_HOURS');
    const done = await VolunteerApplication.updateOne(
      { _id: applicationId, status: 'accepted' },
      { $set: { status: 'completed', hours_logged: given, completed_at: new Date(), status_changed_at: new Date() } }
    );
    if (!done.modifiedCount) throw new OpportunityError('Accept this person before marking their help as done', 409, 'INVALID_STATE');
    application.status = 'completed';
    application.hours_logged = given;
    await this._creditHours(userId, application, given).catch((err) => winstonLogger.warn('Failed to credit volunteer hours', { error: err.message }));

    const opportunity = await VolunteerOpportunity.findById(application.opportunity_id).select('title').lean();
    NotificationDispatcher.notify({
      userId: application.volunteer_id,
      type: 'opportunity_application_completed',
      data: {
        opportunity_id: application.opportunity_id,
        opportunity_title: opportunity?.title,
        business_name: profile.business_name,
        hours: application.hours_logged || undefined,
      },
    });

    return application.toObject();
  }

  /**
   * Load a single application belonging to one of the caller's opportunities
   * (business/owner view), with the volunteer and opportunity populated.
   */
  static async getApplicationForOwner(userId, applicationId) {
    const profile = await this._requireOwnBusiness(userId, true);
    const application = await VolunteerApplication.findById(applicationId)
      .populate('volunteer_id', 'display_name username avatar_url')
      .populate('opportunity_id', 'title category status slots_available slots_filled')
      .lean();
    if (!application || application.business_id.toString() !== profile._id.toString()) {
      throw new OpportunityError('We couldn’t find that application', 404, 'APPLICATION_NOT_FOUND');
    }
    return application;
  }

  /**
   * List applications for one of the caller's opportunities.
   */
  static async listApplicationsForOpportunity(userId, opportunityId, { page = 1, limit = 20, status } = {}) {
    await this._loadOwned(userId, opportunityId, true);
    const skip = (page - 1) * limit;
    const query = { opportunity_id: opportunityId };
    if (status) query.status = status;

    const [applications, total] = await Promise.all([
      VolunteerApplication.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('volunteer_id', 'display_name username avatar_url')
        .lean(),
      VolunteerApplication.countDocuments(query),
    ]);
    return { applications, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * List ALL opportunities owned by the caller's business (any status) for the
   * management dashboard. Unlike browse(), this is not limited to open ones.
   * @param {string} userId
   * @param {Object} [opts] - { page, limit, status }
   */
  static async listOwn(userId, { page = 1, limit = 20, status } = {}) {
    const profile = await this._requireOwnBusiness(userId, true);
    const skip = (page - 1) * limit;
    const query = { business_id: profile._id, deleted_at: null };
    if (status) query.status = status;

    const [docs, total] = await Promise.all([
      VolunteerOpportunity.find(query).sort({ created_at: -1 }).skip(skip).limit(limit),
      VolunteerOpportunity.countDocuments(query),
    ]);

    return {
      opportunities: docs.map((d) => d.getPublicView()),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // ── Volunteer / public-side ──────────────────────────────────

  /**
   * Browse open opportunities with filters (public).
   * @param {Object} opts - { q, category, is_remote, city, page, limit }
   */
  static async browse(opts = {}) {
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(opts.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const query = {
      deleted_at: null,
      status: 'open',
      business_id: { $nin: await outOfSight() },
      $and: [VolunteerOpportunity.stillOn(), ...lookFor(opts.q, ['title', 'description', 'skills_required', 'location.city'])],
    };
    if (opts.category) query.category = opts.category;
    if (opts.is_remote === true || opts.is_remote === 'true') query.is_remote = true;
    if (opts.city) query['location.city'] = new RegExp(`^${escapeRegex(opts.city)}$`, 'i');

    const [docs, total] = await Promise.all([
      VolunteerOpportunity.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('business_id', 'business_name slug logo_url is_verified'),
      VolunteerOpportunity.countDocuments(query),
    ]);

    return {
      opportunities: docs.map((d) => d.getPublicView()),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Jobs of a hidden business can still be opened by its owner and the people who applied. */
  static async getById(opportunityId, viewerId = null) {
    const opportunity = await VolunteerOpportunity.findOne({ _id: opportunityId, deleted_at: null })
      .populate('business_id', 'business_name slug logo_url is_verified');
    if (!opportunity) throw new OpportunityError('We couldn’t find that job', 404, 'OPPORTUNITY_NOT_FOUND');
    const mine = viewerId && String(opportunity.posted_by) === String(viewerId);
    if (!mine && !(await isInSight(opportunity.business_id?._id)) && !(viewerId && (await VolunteerApplication.exists({ opportunity_id: opportunityId, volunteer_id: viewerId })))) {
      throw new OpportunityError('We couldn’t find that job', 404, 'OPPORTUNITY_NOT_FOUND');
    }
    return opportunity.getPublicView();
  }

  /**
   * A volunteer applies to an opportunity.
   * @param {string} volunteerId
   * @param {string} opportunityId
   * @param {Object} data
   */
  static async apply(volunteerId, opportunityId, data = {}) {
    const user = await User.findById(volunteerId);
    if (!user || user.deleted_at) throw new OpportunityError('We couldn’t find your account', 404, 'USER_NOT_FOUND');

    const opportunity = await VolunteerOpportunity.findOne({ _id: opportunityId, deleted_at: null });
    if (!opportunity) throw new OpportunityError('We couldn’t find that job', 404, 'OPPORTUNITY_NOT_FOUND');
    if (!opportunity.isAcceptingApplications() || !(await isInSight(opportunity.business_id))) {
      throw new OpportunityError('This job isn’t taking any more people', 409, 'NOT_ACCEPTING');
    }
    if (opportunity.posted_by.toString() === volunteerId.toString()) {
      throw new OpportunityError('This is your own job post', 400, 'OWN_OPPORTUNITY');
    }

    const existing = await VolunteerApplication.findOne({ opportunity_id: opportunityId, volunteer_id: volunteerId });
    if (existing && existing.status !== 'withdrawn') {
      throw new OpportunityError('You’ve already applied for this job', 409, 'ALREADY_APPLIED');
    }

    const details = {
      message: (data.message || '').trim(),
      relevant_skills: Array.isArray(data.relevant_skills) ? data.relevant_skills : [],
      contact_email: (data.contact_email || '').trim(),
      contact_phone: (data.contact_phone || '').trim(),
      application_answers: this._sanitizeAnswers(data.application_answers),
      status: 'pending',
      decision_note: null,
      status_changed_at: new Date(),
    };
    // Someone who took their application back can apply again.
    const application = existing
      ? await VolunteerApplication.findByIdAndUpdate(existing._id, { $set: details }, { new: true, runValidators: true })
      : await VolunteerApplication.create({ opportunity_id: opportunityId, business_id: opportunity.business_id, volunteer_id: volunteerId, ...details });

    if (!existing) await VolunteerOpportunity.updateOne({ _id: opportunityId }, { $inc: { applications_count: 1 } });

    // Notify the business owner of the new application (best-effort).
    NotificationDispatcher.notify({
      userId: opportunity.posted_by,
      type: 'opportunity_application_received',
      data: {
        opportunity_id: opportunityId,
        opportunity_title: opportunity.title,
        actor_name: user.display_name || user.username || 'A volunteer',
      },
    });

    return application.toObject();
  }

  /**
   * Volunteer withdraws their own pending/accepted application.
   */
  static async withdraw(volunteerId, applicationId) {
    const application = await VolunteerApplication.findById(applicationId);
    if (!application || application.volunteer_id.toString() !== volunteerId.toString()) {
      throw new OpportunityError('We couldn’t find that application', 404, 'APPLICATION_NOT_FOUND');
    }
    const before = await VolunteerApplication.findOneAndUpdate(
      { _id: applicationId, status: { $in: ['pending', 'accepted'] } },
      { $set: { status: 'withdrawn', status_changed_at: new Date() } }
    );
    if (!before) throw new OpportunityError('This application is already closed', 409, 'INVALID_STATE');
    application.status = 'withdrawn';
    if (before.status === 'accepted') {
      await VolunteerOpportunity.updateOne({ _id: application.opportunity_id, slots_filled: { $gt: 0 } }, { $inc: { slots_filled: -1 } });
      // Their place is free again.
      await VolunteerOpportunity.updateOne({ _id: application.opportunity_id, status: 'closed', filled: true }, { $set: { status: 'open', filled: false } });
    }

    const opportunity = await VolunteerOpportunity.findById(application.opportunity_id)
      .select('title posted_by')
      .lean();
    if (opportunity?.posted_by) {
      NotificationDispatcher.notify({
        userId: opportunity.posted_by,
        type: 'opportunity_application_withdrawn',
        data: {
          opportunity_id: application.opportunity_id,
          opportunity_title: opportunity.title,
          actor_name: await this._userName(volunteerId),
        },
      });
    }

    return application.toObject();
  }

  /**
   * List the caller's own applications (volunteer view).
   */
  static async listMyApplications(volunteerId, { page = 1, limit = 20, status } = {}) {
    const skip = (page - 1) * limit;
    const query = { volunteer_id: volunteerId };
    if (status) query.status = status;
    const [applications, total] = await Promise.all([
      VolunteerApplication.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('opportunity_id', 'title category status')
        .populate('business_id', 'business_name slug logo_url')
        .lean(),
      VolunteerApplication.countDocuments(query),
    ]);
    return { applications, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Normalise category-specific answers into a clean [{ key, label, value }]
   * array, dropping empty entries and capping size. Stored verbatim so the
   * reviewer UI can render labels without the form schema.
   * @private
   */
  static _sanitizeAnswers(answers) {
    if (!Array.isArray(answers)) return [];
    return answers
      .filter((a) => a && typeof a.key === 'string' && a.key.trim())
      .slice(0, 40)
      .map((a) => ({
        key: String(a.key).slice(0, 100),
        label: typeof a.label === 'string' ? a.label.slice(0, 200) : '',
        value:
          typeof a.value === 'string'
            ? a.value.slice(0, 2000)
            : Array.isArray(a.value)
              ? a.value.map((v) => String(v).slice(0, 500)).slice(0, 30)
              : a.value,
      }))
      .filter((a) => a.value !== '' && a.value !== null && a.value !== undefined);
  }

  /**
   * Load an opportunity owned by the caller or throw.
   * @private
   */
  static async _loadOwned(userId, opportunityId, evenSuspended = false) {
    const profile = await this._requireOwnBusiness(userId, evenSuspended);
    const opportunity = await VolunteerOpportunity.findOne({ _id: opportunityId, deleted_at: null });
    if (!opportunity) throw new OpportunityError('We couldn’t find that job', 404, 'OPPORTUNITY_NOT_FOUND');
    if (opportunity.business_id.toString() !== profile._id.toString()) {
      throw new OpportunityError('That job belongs to another business', 403, 'FORBIDDEN');
    }
    return opportunity;
  }
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = VolunteerOpportunityService;
module.exports.OpportunityError = OpportunityError;
