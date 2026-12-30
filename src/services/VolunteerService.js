const { logger } = require('../utils/logger');
const mongoose = require('mongoose');
const VolunteerOffer = require('../models/VolunteerOffer');
const VolunteerProfile = require('../models/VolunteerProfile');
const VolunteerAssignment = require('../models/VolunteerAssignment');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const VolunteerHourLog = require('../models/VolunteerHourLog');
const NotificationDispatcher = require('./NotificationDispatcher');
const VolunteerProgramService = require('./VolunteerProgramService');
const { VOLUNTEER_XP } = require('../config/volunteerProgram');

/** An error whose message is meant for the person using the site. */
const fail = (message, statusCode = 400, code = 'VOLUNTEER_ERROR') => Object.assign(new Error(message), { statusCode, code });
const same = (a, b) => String(a?._id ?? a) === String(b);

/**
 * Volunteer Service
 * Business logic for volunteer management, offer creation, and acceptance workflows
 */
class VolunteerService {
  /**
   * Someone offers their time or skills to a campaign.
   */
  async createOffer(volunteerId, campaignId, data) {
    const campaign = await Campaign.findById(campaignId).select('title creator_id status is_deleted').lean();
    if (!campaign || campaign.is_deleted || campaign.status === 'draft') throw fail('We couldn’t find that campaign', 404, 'CAMPAIGN_NOT_FOUND');
    if (same(campaign.creator_id, volunteerId)) throw fail('This is your own campaign', 400, 'OWN_CAMPAIGN');
    if (campaign.status !== 'active') throw fail('This campaign isn’t taking offers of help right now', 409, 'NOT_ACTIVE');

    const already = await VolunteerOffer.findOne({
      volunteer_id: volunteerId,
      campaign_id: campaignId,
      deleted_at: null,
      $or: [{ status: 'accepted' }, { status: 'pending', expires_at: { $gt: new Date() } }],
    }).select('status');
    if (already) {
      throw fail(already.status === 'accepted' ? 'They’ve already accepted your help' : 'You’ve already offered to help. They haven’t answered yet.', 409, 'DUPLICATE_OFFER');
    }

    const offer = await VolunteerOffer.create({
      volunteer_id: volunteerId,
      campaign_id: campaignId,
      creator_id: campaign.creator_id,
      offer_type: data.offerType,
      title: data.title,
      description: data.description,
      skills: data.skills || [],
      availability: {
        start_date: new Date(data.availabilityStartDate),
        end_date: new Date(data.availabilityEndDate),
        hours_per_week: data.hoursPerWeek,
        flexible: data.flexible || false,
      },
      estimated_hours: data.estimatedHours,
      experience_level: data.experienceLevel,
      is_certified: data.isCertified || false,
      certification_details: data.certificationDetails,
      contact_details: { email: data.contactEmail, phone: data.contactPhone },
    });
    this._tellAboutOffer(offer, campaign.creator_id, 'volunteer_request', campaign);
    return offer;
  }

  _tellAboutOffer(offer, userId, type, campaign, extra = {}) {
    Promise.all([
      this._userDisplayName(offer.volunteer_id, 'Someone'),
      campaign || Campaign.findById(offer.campaign_id).select('title').lean(),
    ])
      .then(([actor_name, c]) =>
        NotificationDispatcher.notify({
          userId,
          type,
          data: { actor_name, campaign_id: offer.campaign_id, campaign_title: c?.title, offer_title: offer.title, ...extra },
        })
      )
      .catch((err) => logger.warn('Offer notification failed', { type, error: err.message }));
  }

  /**
   * Create a direct assignment request (employer/creator invites a specific
   * volunteer to help on one of their campaigns). Powers
   * POST /volunteers/:id/request-assignment.
   *
   * @param {Object} params
   * @param {String} params.volunteer_id - VolunteerProfile _id being invited
   * @param {String} params.campaign_id - Campaign the work is for
   * @param {String} params.creator_id - User making the request (must own the campaign)
   * @param {String} params.title
   * @param {String} params.description
   * @param {String[]} [params.required_skills]
   * @param {Number} params.estimated_hours
   * @param {Date} params.start_date
   * @param {Date} params.deadline
   * @returns {Promise<VolunteerAssignment>}
   */
  async createAssignment(params) {
    const {
      volunteer_id,
      campaign_id,
      creator_id,
      title,
      description,
      required_skills = [],
      estimated_hours,
      start_date,
      deadline,
    } = params;

    // 1. Volunteer must exist and be available for work.
    const volunteer = await VolunteerProfile.findById(volunteer_id);
    if (!volunteer || volunteer.deleted_at) {
      const error = new Error('Volunteer not found');
      error.statusCode = 404;
      error.code = 'VOLUNTEER_NOT_FOUND';
      throw error;
    }
    if (!volunteer.isAvailable()) {
      throw fail('This volunteer isn’t taking invitations right now', 409, 'VOLUNTEER_UNAVAILABLE');
    }
    if (same(volunteer.user_id, creator_id)) throw fail('You can’t invite yourself', 400, 'OWN_PROFILE');

    // 2. Campaign must exist and be owned by the requester (you can only invite
    //    volunteers to your own campaign).
    const campaign = await Campaign.findById(campaign_id);
    if (!campaign) {
      const error = new Error('Campaign not found');
      error.statusCode = 404;
      error.code = 'CAMPAIGN_NOT_FOUND';
      throw error;
    }
    if (campaign.creator_id.toString() !== creator_id.toString()) {
      const error = new Error('You can only invite volunteers to your own campaigns');
      error.statusCode = 403;
      error.code = 'NOT_CAMPAIGN_OWNER';
      throw error;
    }
    if (campaign.is_deleted || !['active', 'paused'].includes(campaign.status)) {
      throw fail('Choose a campaign that’s still running', 409, 'NOT_ACTIVE');
    }

    // 3. Avoid duplicate open invites for the same volunteer + campaign.
    const existing = await VolunteerAssignment.findOne({
      volunteer_id,
      campaign_id,
      status: { $in: ['requested', 'accepted', 'in_progress'] },
      deleted_at: null,
    });
    if (existing) {
      const error = new Error('You’ve already invited them to this campaign');
      error.statusCode = 409;
      error.code = 'DUPLICATE_ASSIGNMENT';
      throw error;
    }

    // 4. Create the assignment (status defaults to 'requested').
    const assignment = await VolunteerAssignment.create({
      volunteer_id,
      campaign_id,
      creator_id,
      title,
      description,
      required_skills: (required_skills || []).slice(0, 10),
      estimated_hours,
      start_date,
      deadline,
    });

    // 5. Mirror onto the volunteer profile's embedded assignment list.
    try {
      await volunteer.addAssignment({
        assignment_id: assignment._id,
        campaign_id,
        status: 'assigned',
      });
    } catch (err) {
      logger.warn('Failed to mirror assignment onto volunteer profile', {
        assignmentId: assignment._id.toString(),
        error: err.message,
      });
    }

    logger.info('Volunteer assignment created', {
      assignmentId: assignment._id.toString(),
      volunteerId: volunteer_id,
      campaignId: campaign_id,
      creatorId: creator_id,
    });

    // Best-effort: notify the invited volunteer.
    try {
      const inviterName = await this._userDisplayName(creator_id, 'A campaign creator');
      await NotificationDispatcher.notify({
        userId: volunteer.user_id,
        type: 'volunteer_assignment_invited',
        data: {
          campaign_id,
          campaign_title: campaign.title,
          actor_name: inviterName,
          role_title: assignment.title,
          assignment_id: assignment._id,
        },
      });
    } catch (err) {
      logger.warn('Failed to dispatch assignment invite notification', {
        assignmentId: assignment._id.toString(),
        error: err.message,
      });
    }

    return assignment;
  }

  /**
   * Load an assignment by id (throws a 404-style error if missing/deleted).
   * @private
   */
  async _getAssignmentOr404(assignmentId) {
    const assignment = await VolunteerAssignment.findById(assignmentId);
    if (!assignment || assignment.deleted_at) {
      const error = new Error('Assignment not found');
      error.statusCode = 404;
      error.code = 'ASSIGNMENT_NOT_FOUND';
      throw error;
    }
    return assignment;
  }

  /**
   * Sync an embedded assignment record on the volunteer profile.
   * @private
   */
  async _syncProfileAssignment(volunteerId, assignmentId, patch) {
    try {
      // One database step, so it can't overwrite hours approved at the same moment.
      const set = Object.fromEntries(Object.entries(patch).map(([k, v]) => [`assignments.$[a].${k}`, v]));
      await VolunteerProfile.updateOne({ _id: volunteerId }, { $set: set }, { arrayFilters: [{ 'a.assignment_id': new mongoose.Types.ObjectId(String(assignmentId)) }] });
    } catch (err) {
      logger.warn('Failed to sync embedded assignment on volunteer profile', {
        volunteerId,
        assignmentId,
        error: err.message,
      });
    }
  }

  /**
   * Resolve a display name for a user id (best-effort).
   * @private
   */
  /** Move an invitation on, only if it's still where we expect it. */
  async _move(assignmentId, volunteerId, from, set) {
    const assignment = await VolunteerAssignment.findOneAndUpdate(
      { _id: assignmentId, volunteer_id: volunteerId, deleted_at: null, status: { $in: from } },
      { $set: set },
      { new: true, runValidators: true }
    );
    if (assignment) return assignment;
    const found = await this._getAssignmentOr404(assignmentId);
    if (!same(found.volunteer_id, volunteerId)) throw fail('That invitation was sent to someone else', 403, 'FORBIDDEN');
    throw fail(
      { requested: 'Say yes to this invitation first', completed: 'This job is already finished', rejected: 'You’ve already turned this down', cancelled: 'This invitation was cancelled' }[found.status] || 'You’ve already said yes to this',
      409,
      'INVALID_STATUS'
    );
  }

  async _userDisplayName(userId, fallback = 'Someone') {
    try {
      const user = await User.findById(userId).select('display_name username').lean();
      return user?.display_name || user?.username || fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Resolve a display name for a VolunteerProfile id (best-effort).
   * @private
   */
  async _volunteerDisplayName(volunteerId, fallback = 'A volunteer') {
    try {
      const profile = await VolunteerProfile.findById(volunteerId).select('user_id').lean();
      if (!profile) return fallback;
      return this._userDisplayName(profile.user_id, fallback);
    } catch {
      return fallback;
    }
  }

  /**
   * Notify the campaign creator about an assignment state change. Best-effort —
   * the dispatcher never throws, and we swallow any lookup errors.
   * @private
   */
  async _notifyCreator(assignment, type, extra = {}) {
    try {
      const [campaign, actorName] = await Promise.all([
        Campaign.findById(assignment.campaign_id).select('title').lean(),
        this._volunteerDisplayName(assignment.volunteer_id),
      ]);
      await NotificationDispatcher.notify({
        userId: assignment.creator_id,
        type,
        data: {
          campaign_id: assignment.campaign_id,
          campaign_title: campaign?.title,
          actor_name: actorName,
          role_title: assignment.title,
          assignment_id: assignment._id,
          ...extra,
        },
      });
    } catch (err) {
      logger.warn('Failed to dispatch volunteer assignment notification', {
        assignmentId: assignment?._id?.toString(),
        type,
        error: err.message,
      });
    }
  }

  /**
   * Volunteer accepts an assignment invite (requested -> accepted).
   * @param {String} assignmentId
   * @param {String} volunteerId - VolunteerProfile _id (already ownership-checked by controller)
   */
  async acceptAssignment(assignmentId, volunteerId) {
    const assignment = await this._move(assignmentId, volunteerId, ['requested'], { status: 'accepted', 'timestamps_detailed.accepted_at': new Date() });
    await this._syncProfileAssignment(volunteerId, assignmentId, {
      status: 'accepted',
      started_date: new Date(),
    });
    logger.info('Volunteer assignment accepted', { assignmentId, volunteerId });
    await this._notifyCreator(assignment, 'volunteer_assignment_accepted');
    // Open the direct-messaging channel so creator and volunteer can coordinate.
    await this._openAssignmentConversation(assignment);
    return assignment;
  }

  /**
   * Open (or reuse) the 1:1 messaging thread between the campaign creator and
   * the volunteer once an assignment is accepted, and drop in a system message
   * so the thread surfaces in both inboxes immediately. Best-effort: messaging
   * failures never block the acceptance flow.
   * @private
   * @param {VolunteerAssignment} assignment
   */
  async _openAssignmentConversation(assignment) {
    try {
      const MessagingService = require('./MessagingService');

      // The assignment stores the VolunteerProfile id; messaging needs the User id.
      const profile = await VolunteerProfile.findById(assignment.volunteer_id)
        .select('user_id')
        .lean();
      const volunteerUserId = profile?.user_id;
      if (!volunteerUserId) return;

      // Don't open a thread with yourself (creator can't be their own volunteer).
      if (volunteerUserId.toString() === assignment.creator_id.toString()) return;

      const { conversation, created } = await MessagingService.getOrCreateConversation({
        initiatorId: assignment.creator_id,
        recipientId: volunteerUserId,
        contextType: 'volunteer',
        campaignId: assignment.campaign_id,
        subject: assignment.title,
      });

      // Only post the opening system message on first creation, to avoid
      // spamming the thread if an assignment is somehow re-accepted.
      if (created) {
        const volunteerName = await this._userDisplayName(volunteerUserId, 'The volunteer');
        await MessagingService.sendMessage({
          conversation,
          senderId: assignment.creator_id,
          body: `${volunteerName} accepted the invitation for "${assignment.title}". You can coordinate the work here.`,
          isSystem: true,
        });
      }
    } catch (err) {
      logger.warn('Failed to open assignment conversation', {
        assignmentId: assignment?._id?.toString(),
        error: err.message,
      });
    }
  }

  /**
   * Volunteer declines an assignment invite (requested -> rejected).
   * @param {String} assignmentId
   * @param {String} volunteerId - VolunteerProfile _id
   * @param {String} [reason]
   */
  async declineAssignment(assignmentId, volunteerId, reason) {
    const assignment = await this._move(assignmentId, volunteerId, ['requested'], { status: 'rejected', rejection_reason: String(reason || 'Declined by volunteer').slice(0, 500) });
    await this._syncProfileAssignment(volunteerId, assignmentId, { status: 'cancelled' });
    logger.info('Volunteer assignment declined', { assignmentId, volunteerId });
    await this._notifyCreator(assignment, 'volunteer_assignment_declined', { reason: reason || undefined });
    return assignment;
  }

  /**
   * Volunteer marks an assignment complete with hours + notes.
   * Updates the volunteer's lifetime totals.
   * @param {String} assignmentId
   * @param {String} volunteerId - VolunteerProfile _id
   * @param {Number} hours
   * @param {String} [notes]
   */
  async completeAssignment(assignmentId, volunteerId, hours, notes) {
    const numHours = Number(hours);
    if (!(numHours >= 0.25 && numHours <= 300)) throw fail('Enter the hours it took, between a quarter of an hour and 300', 400, 'VALIDATION_ERROR');
    if (notes && String(notes).length > 1000) throw fail('Keep your note under 1,000 characters', 400, 'VALIDATION_ERROR');
    const assignment = await this._move(assignmentId, volunteerId, ['accepted', 'in_progress'], {
      status: 'completed',
      actual_hours: numHours,
      completion_notes: notes,
      'timestamps_detailed.completed_at': new Date(),
    });
    await this._syncProfileAssignment(volunteerId, assignmentId, { status: 'completed', hours_logged: numHours, completed_date: new Date() });
    const profile = await VolunteerProgramService.credit(volunteerId, { xp: VOLUNTEER_XP.assignment_completed, inc: { total_assignments: 1 } });
    // The time counts once the organizer says it's right, like any other hours.
    await VolunteerHourLog.create({
      volunteer_id: profile.user_id,
      volunteer_profile_id: volunteerId,
      source: 'assignment',
      assignment_id: assignment._id,
      whole_job: true,
      campaign_id: assignment.campaign_id,
      hours: numHours,
      activity_date: new Date(),
      description: [assignment.title, notes].filter(Boolean).join(': ').slice(0, 2000),
    });
    logger.info('Volunteer assignment completed', { assignmentId, volunteerId, hours: numHours });
    await this._notifyCreator(assignment, 'volunteer_assignment_completed', { hours: numHours });
    return assignment;
  }

  /**
   * Campaign owner reviews a completed assignment. Mirrors the review onto the
   * volunteer profile and recomputes their average rating.
   * @param {String} assignmentId
   * @param {String} creatorId - requester (must own the assignment)
   * @param {Number} rating - 1..5
   * @param {String} [comment]
   */
  async addAssignmentReview(assignmentId, creatorId, rating, comment) {
    const numRating = Number(rating);
    if (!(numRating >= 1 && numRating <= 5)) throw fail('Choose between 1 and 5 stars', 400, 'VALIDATION_ERROR');
    if (comment && String(comment).length > 500) throw fail('Keep your review under 500 characters', 400, 'VALIDATION_ERROR');
    const assignment = await VolunteerAssignment.findOneAndUpdate(
      { _id: assignmentId, creator_id: creatorId, status: 'completed', 'review.rating': null, deleted_at: null },
      { $set: { review: { rating: numRating, comment, reviewed_at: new Date() }, 'timestamps_detailed.reviewed_at': new Date() } },
      { new: true, runValidators: true }
    );
    if (!assignment) {
      const found = await this._getAssignmentOr404(assignmentId);
      if (!same(found.creator_id, creatorId)) throw fail('Only the person who invited them can review this', 403, 'FORBIDDEN');
      throw fail(found.status === 'completed' ? 'You’ve already reviewed this' : 'You can leave a review once the job is finished', 409, 'INVALID_STATUS');
    }

    // Mirror onto the profile + recompute average rating.
    try {
      const profile = await VolunteerProfile.findById(assignment.volunteer_id);
      if (profile) {
        await profile.addReview({
          creator_id: creatorId,
          campaign_id: assignment.campaign_id,
          rating: numRating,
          comment,
        });
        await VolunteerProgramService.credit(profile._id, {});
      }
    } catch (err) {
      logger.warn('Failed to mirror assignment review onto profile', {
        assignmentId,
        error: err.message,
      });
    }

    logger.info('Volunteer assignment reviewed', { assignmentId, creatorId, rating: numRating });

    // Best-effort: notify the volunteer about their review.
    try {
      const profile = await VolunteerProfile.findById(assignment.volunteer_id).select('user_id').lean();
      const campaign = await Campaign.findById(assignment.campaign_id).select('title').lean();
      if (profile) {
        await NotificationDispatcher.notify({
          userId: profile.user_id,
          type: 'volunteer_assignment_reviewed',
          data: {
            campaign_id: assignment.campaign_id,
            campaign_title: campaign?.title,
            role_title: assignment.title,
            assignment_id: assignment._id,
            rating: numRating,
          },
        });
      }
    } catch (err) {
      logger.warn('Failed to dispatch assignment review notification', {
        assignmentId,
        error: err.message,
      });
    }

    return assignment;
  }

  /**
   * Volunteer hours summary for a period (all|year|month|week), derived from
   * completed assignments.
   * @param {String} volunteerId - VolunteerProfile _id
   * @param {String} [period='all']
   */
  async getVolunteerHours(volunteerId, period = 'all') {
    const profile = await VolunteerProfile.findById(volunteerId).lean();
    if (!profile) {
      const error = new Error('Volunteer not found');
      error.statusCode = 404;
      error.code = 'VOLUNTEER_NOT_FOUND';
      throw error;
    }

    const now = new Date();
    let start = null;
    if (period === 'week') start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    else if (period === 'month') start = new Date(now.getFullYear(), now.getMonth(), 1);
    else if (period === 'year') start = new Date(now.getFullYear(), 0, 1);

    const match = { volunteer_id: profile._id, status: 'completed', deleted_at: null };
    if (start) match['timestamps_detailed.completed_at'] = { $gte: start };

    const completed = await VolunteerAssignment.find(match)
      .select('actual_hours timestamps_detailed.completed_at title')
      .lean();

    const periodHours = completed.reduce((sum, a) => sum + (a.actual_hours || 0), 0);

    return {
      period,
      total_hours: periodHours,
      completed_assignments: completed.length,
      lifetime_hours: profile.total_hours || 0,
      lifetime_assignments: profile.total_assignments || 0,
    };
  }

  /**
   * List assignments for the volunteer owned by a user (their invite inbox).
   * @param {String} userId - User id
   * @param {Object} [opts] - { status }
   */
  async listVolunteerAssignments(userId, opts = {}) {
    const profile = await VolunteerProfile.findByUserId(userId);
    if (!profile) {
      return { volunteer_id: null, assignments: [] };
    }
    const query = { volunteer_id: profile._id, deleted_at: null };
    if (opts.status) query.status = opts.status;

    const assignments = await VolunteerAssignment.find(query)
      .sort({ 'timestamps_detailed.requested_at': -1 })
      .populate('campaign_id', 'title image_url')
      .populate('creator_id', 'display_name username profile_picture avatar_url')
      .lean();

    return { volunteer_id: profile._id, assignments };
  }

  /**
   * List assignments a creator/employer has sent (their "sent invitations"),
   * with the volunteer's user info resolved for display + review.
   * @param {String} creatorId - User id of the requester
   * @param {Object} [opts] - { status, campaign_id }
   */
  async listCreatorAssignments(creatorId, opts = {}) {
    const query = { creator_id: creatorId, deleted_at: null };
    if (opts.status) query.status = opts.status;
    if (opts.campaign_id) query.campaign_id = opts.campaign_id;

    const assignments = await VolunteerAssignment.find(query)
      .sort({ 'timestamps_detailed.requested_at': -1 })
      .populate('campaign_id', 'title image_url')
      .populate({
        path: 'volunteer_id',
        select: 'user_id headline rating',
        populate: { path: 'user_id', select: 'display_name username profile_picture avatar_url' },
      })
      .lean();

    return { assignments };
  }

  /**
   * Get offers for a campaign
   * @param {String} campaignId - Campaign ID
   * @param {Object} options - { status, page, limit, sortBy, sortOrder }
   * @returns {Promise<{data: VolunteerOffer[], pagination: Object}>}
   */
  async getCampaignOffers(campaignId, options = {}) {
    try {
      const { status, page = 1, limit = 20, sortBy = 'created_at', sortOrder = 'desc' } = options;

      const query = { campaign_id: campaignId, deleted_at: null };
      if (status) query.status = status;

      const skip = (page - 1) * limit;
      const sortOption = { [sortBy]: sortOrder === 'desc' ? -1 : 1 };

      const [data, total] = await Promise.all([
        VolunteerOffer.find(query)
          .populate('volunteer_id', 'display_name username profile_picture')
          .populate('campaign_id', 'title')
          .sort(sortOption)
          .skip(skip)
          .limit(limit),
        VolunteerOffer.countDocuments(query),
      ]);

      return {
        data,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
          hasMore: page * limit < total,
        },
      };
    } catch (error) {
      logger.error('Error getting campaign offers', {
        campaignId,
        error: error.message,
      });
      throw error;
    }
  }

  /** One offer, for the two people it concerns (and staff). */
  async getOfferDetail(offerId, viewerId, isAdmin = false) {
    const offer = await VolunteerOffer.findOne({ _id: offerId, deleted_at: null })
      .populate('volunteer_id', 'display_name username profile_picture')
      .populate('campaign_id', 'title');
    if (!offer || !(isAdmin || same(offer.creator_id, viewerId) || same(offer.volunteer_id, viewerId))) {
      throw fail('We couldn’t find that offer', 404, 'OFFER_NOT_FOUND');
    }
    return offer;
  }

  /** Answer or finish an offer, only if it's still where we expect it. */
  async _moveOffer(offerId, creatorId, from, set) {
    const offer = await VolunteerOffer.findOneAndUpdate(
      { _id: offerId, creator_id: creatorId, deleted_at: null, status: from },
      { $set: { ...set, status_changed_at: new Date() } },
      { new: true }
    )
      .populate('volunteer_id', 'display_name username profile_picture')
      .populate('campaign_id', 'title');
    if (offer) return offer;
    const found = await VolunteerOffer.findById(offerId).select('creator_id status deleted_at').lean();
    if (!found || found.deleted_at) throw fail('We couldn’t find that offer', 404, 'OFFER_NOT_FOUND');
    if (!same(found.creator_id, creatorId)) throw fail('Only the campaign’s organizer can answer this', 403, 'FORBIDDEN');
    throw fail(from === 'pending' ? 'You’ve already answered this offer' : 'Accept this offer before marking it as done', 409, 'INVALID_OFFER_STATUS');
  }

  async acceptOffer(offerId, creatorId, note) {
    const offer = await this._moveOffer(offerId, creatorId, 'pending', { status: 'accepted', started_at: new Date() });
    this._tellAboutOffer(offer, offer.volunteer_id._id, 'volunteer_offer_accepted', offer.campaign_id, { campaign_id: offer.campaign_id._id });
    // A conversation gives both people somewhere to make plans.
    try {
      const MessagingService = require('./MessagingService');
      const { conversation, created } = await MessagingService.getOrCreateConversation({
        initiatorId: creatorId,
        recipientId: offer.volunteer_id._id,
        contextType: 'volunteer',
        campaignId: offer.campaign_id._id,
        subject: offer.title,
      });
      if (created) await MessagingService.sendMessage({ conversation, senderId: creatorId, body: `Your offer “${offer.title}” was accepted. You can make plans here.`, isSystem: true });
      if (note) await MessagingService.sendMessage({ conversation, senderId: creatorId, body: note });
    } catch (err) {
      logger.warn('Failed to open offer conversation', { offerId, error: err.message });
    }
    return offer;
  }

  async declineOffer(offerId, creatorId, reason) {
    const offer = await this._moveOffer(offerId, creatorId, 'pending', { status: 'declined', decline_reason: reason || 'Not specified' });
    this._tellAboutOffer(offer, offer.volunteer_id._id, 'volunteer_offer_declined', offer.campaign_id, { campaign_id: offer.campaign_id._id, reason: reason || undefined });
    return offer;
  }

  /** The organizer says the help is finished, and how long it took. */
  async completeOffer(offerId, creatorId, hours, notes) {
    const before = await VolunteerOffer.findById(offerId).select('estimated_hours').lean();
    const given = hours ?? before?.estimated_hours ?? 0;
    const offer = await this._moveOffer(offerId, creatorId, 'accepted', {
      status: 'completed',
      actual_hours_completed: given,
      completion_notes: notes || 'Marked as done',
      completed_at: new Date(),
    });
    // The organizer has just confirmed the time, so it counts straight away.
    const profile = given > 0 && (await VolunteerProfile.findByUserId(offer.volunteer_id._id));
    if (profile) {
      await VolunteerHourLog.create({
        volunteer_id: offer.volunteer_id._id,
        volunteer_profile_id: profile._id,
        source: 'campaign',
        whole_job: true,
        campaign_id: offer.campaign_id._id,
        hours: Math.min(300, Math.max(0.25, given)),
        activity_date: new Date(),
        description: offer.title,
        status: 'verified',
        verified_by: creatorId,
        verified_at: new Date(),
        verifier_role: 'creator',
      });
      await VolunteerProgramService.credit(profile._id, { hours: given, xp: Math.round(given * VOLUNTEER_XP.per_verified_hour) });
    }
    this._tellAboutOffer(offer, offer.volunteer_id._id, 'volunteer_offer_completed', offer.campaign_id, { campaign_id: offer.campaign_id._id });
    return offer;
  }

  /**
   * Get volunteer's offers
   * @param {String} volunteerId - Volunteer ID
   * @param {Object} options - { status, page, limit, sortBy, sortOrder }
   * @returns {Promise<{data: VolunteerOffer[], pagination: Object}>}
   */
  async getMyOffers(volunteerId, options = {}) {
    try {
      const { status, page = 1, limit = 20, sortBy = 'created_at', sortOrder = 'desc' } = options;

      const query = { volunteer_id: volunteerId, deleted_at: null };
      if (status) query.status = status;

      const skip = (page - 1) * limit;
      const sortOption = { [sortBy]: sortOrder === 'desc' ? -1 : 1 };

      const [data, total] = await Promise.all([
        VolunteerOffer.find(query)
          .populate('campaign_id', 'title status goal_amount created_at')
          .sort(sortOption)
          .skip(skip)
          .limit(limit),
        VolunteerOffer.countDocuments(query),
      ]);

      return {
        data,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
          hasMore: page * limit < total,
        },
      };
    } catch (error) {
      logger.error('Error getting my offers', {
        volunteerId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get volunteer metrics for a campaign
   * @param {String} campaignId - Campaign ID
   * @returns {Promise<Object>}
   */
  async getVolunteerMetrics(campaignId) {
    try {
      const metrics = await VolunteerOffer.aggregate([
        { $match: { campaign_id: new mongoose.Types.ObjectId(campaignId), deleted_at: null } },
        {
          $facet: {
            total: [{ $count: 'count' }],
            by_status: [
              { $group: { _id: '$status', count: { $sum: 1 } } },
            ],
            total_hours_offered: [
              { $group: { _id: null, total: { $sum: '$estimated_hours' } } },
            ],
            total_hours_completed: [
              { $match: { status: 'completed' } },
              { $group: { _id: null, total: { $sum: '$actual_hours_completed' } } },
            ],
            active_volunteers: [
              { $match: { status: 'accepted' } },
              { $group: { _id: '$volunteer_id' } },
              { $count: 'count' },
            ],
            average_rating: [
              { $match: { 'review.rating': { $exists: true } } },
              { $group: { _id: null, avg: { $avg: '$review.rating' } } },
            ],
          },
        },
      ]);

      return {
        total_offers: metrics[0].total[0]?.count || 0,
        by_status: metrics[0].by_status.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        total_hours_offered: metrics[0].total_hours_offered[0]?.total || 0,
        total_hours_completed: metrics[0].total_hours_completed[0]?.total || 0,
        active_volunteers: metrics[0].active_volunteers[0]?.count || 0,
        average_rating: metrics[0].average_rating[0]?.avg || 0,
      };
    } catch (error) {
      logger.error('Error getting volunteer metrics', {
        campaignId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Add review to completed offer
   * @param {String} offerId - Offer ID
   * @param {String} creatorId - Creator ID
   * @param {Object} reviewData - { rating, comment }
   * @returns {Promise<VolunteerOffer>}
   */
  async addReview(offerId, creatorId, reviewData) {
    try {
      const offer = await VolunteerOffer.findById(offerId);
      if (!offer || offer.deleted_at) {
        const error = new Error('Offer not found');
        error.statusCode = 404;
        error.code = 'OFFER_NOT_FOUND';
        throw error;
      }

      // Verify creator authorization
      if (offer.creator_id.toString() !== creatorId) {
        const error = new Error('Unauthorized to review this offer');
        error.statusCode = 403;
        error.code = 'FORBIDDEN';
        throw error;
      }

      // Check offer status
      if (offer.status !== 'completed') {
        const error = new Error('Can only review completed offers');
        error.statusCode = 400;
        error.code = 'INVALID_OFFER_STATUS';
        throw error;
      }

      await offer.addReview(reviewData);

      logger.info('Volunteer offer reviewed', {
        offerId,
        rating: reviewData.rating,
      });

      return offer;
    } catch (error) {
      logger.error('Error adding review', {
        offerId,
        creatorId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Add feedback to completed offer
   * @param {String} offerId - Offer ID
   * @param {String} creatorId - Creator ID
   * @param {Object} feedbackData - Feedback details
   * @returns {Promise<VolunteerOffer>}
   */
  async addFeedback(offerId, creatorId, feedbackData) {
    try {
      const offer = await VolunteerOffer.findById(offerId);
      if (!offer || offer.deleted_at) {
        const error = new Error('Offer not found');
        error.statusCode = 404;
        error.code = 'OFFER_NOT_FOUND';
        throw error;
      }

      // Verify creator authorization
      if (offer.creator_id.toString() !== creatorId) {
        const error = new Error('Unauthorized to give feedback on this offer');
        error.statusCode = 403;
        error.code = 'FORBIDDEN';
        throw error;
      }

      // Check offer status
      if (offer.status !== 'completed') {
        const error = new Error('Can only give feedback on completed offers');
        error.statusCode = 400;
        error.code = 'INVALID_OFFER_STATUS';
        throw error;
      }

      await offer.addFeedback(feedbackData);

      logger.info('Volunteer offer feedback added', {
        offerId,
        helpful: feedbackData.helpful,
      });

      return offer;
    } catch (error) {
      logger.error('Error adding feedback', {
        offerId,
        creatorId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get platform volunteer statistics
   * @returns {Promise<Object>}
   */
  async getPlatformStatistics() {
    try {
      const stats = await VolunteerOffer.getPlatformStatistics();
      return stats;
    } catch (error) {
      logger.error('Error getting platform statistics', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Soft delete an offer
   * @param {String} offerId - Offer ID
   * @param {String} userId - User requesting deletion
   * @returns {Promise<VolunteerOffer>}
   */
  async deleteOffer(offerId, userId) {
    try {
      const offer = await VolunteerOffer.findById(offerId);
      if (!offer || offer.deleted_at) {
        const error = new Error('Offer not found');
        error.statusCode = 404;
        error.code = 'OFFER_NOT_FOUND';
        throw error;
      }

      // Check authorization - volunteer or creator can delete
      if (
        offer.volunteer_id.toString() !== userId &&
        offer.creator_id.toString() !== userId
      ) {
        const error = new Error('Unauthorized to delete this offer');
        error.statusCode = 403;
        error.code = 'FORBIDDEN';
        throw error;
      }

      offer.deleted_at = new Date();
      await offer.save();

      logger.info('Volunteer offer deleted', {
        offerId,
        userId,
      });

      return offer;
    } catch (error) {
      logger.error('Error deleting offer', {
        offerId,
        userId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * What the website gets. The volunteer was promised that the organizer sees
   * their email and phone only after accepting.
   */
  transformOfferForAPI(offer, viewerId) {
    const o = offer.toObject ? offer.toObject() : offer;
    const who = o.volunteer_id?._id ? o.volunteer_id : null;
    const own = same(o.volunteer_id, viewerId);
    const shared = own || ['accepted', 'completed'].includes(o.status);
    const lapsed = o.status === 'pending' && o.expires_at && o.expires_at < new Date();
    return {
      id: o._id,
      campaign_id: o.campaign_id?._id ?? o.campaign_id,
      campaign_title: o.campaign_id?.title,
      volunteer_id: who?._id ?? o.volunteer_id,
      volunteer_name: who ? who.display_name || who.username || null : null,
      volunteer_picture: who?.profile_picture || null,
      offer_type: o.offer_type,
      title: o.title,
      description: o.description,
      skills: o.skills || [],
      availability: o.availability,
      estimated_hours: o.estimated_hours,
      actual_hours: o.actual_hours_completed || null,
      experience_level: o.experience_level,
      status: lapsed ? 'expired' : o.status,
      decline_reason: o.decline_reason,
      completion_notes: o.completion_notes,
      contact_details: shared ? o.contact_details : null,
      created_at: o.created_at,
      completed_at: o.completed_at,
    };
  }
}

module.exports = new VolunteerService();
