const VolunteerProfile = require('../models/VolunteerProfile');
const User = require('../models/User');
const VolunteerService = require('../services/VolunteerService');
const { winstonLogger } = require('../utils/logger');

const escapeRegex = (text) => String(text).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What other people see. The website promises that only the contact method
 * someone picked is shown, and nobody needs to know exactly where they live.
 */
function publicView(v) {
  const { contact = {}, hope_responder: hr = {}, assignments, suspended_reason, suspended_until, deleted_at, ...rest } = v;
  const way = contact.preferred_method || 'inApp';
  return {
    ...rest,
    contact: { preferred_method: way, ...(way !== 'inApp' && { [way]: contact[way] || '' }) },
    hope_responder: { enrolled: !!hr.enrolled, verified: !!hr.verified, status: hr.status, resolved_count: hr.resolved_count || 0 },
  };
}

/**
 * Volunteer Controller
 * Handles volunteer registration, profile management, assignments, and tracking
 */

/**
 * GET /volunteers
 * List all volunteers with optional filtering and sorting
 * Query params: type, minRating, sortBy(rating|hours|recent), skip, limit
 */
exports.listVolunteers = async (req, res, next) => {
  try {
    const {
      type,
      minRating = 0,
      sortBy = 'rating',
      skip = 0,
      limit = 20,
      search,
      skills,
      experience_level,
      open_to,
      city,
    } = req.query;

    // Build filter
    const filter = {
      status: 'active',
      deleted_at: null,
      rating: { $gte: Number(minRating) || 0 },
    };

    if (type) {
      filter.volunteering_type = type;
    }
    if (experience_level) {
      filter.experience_level = experience_level;
    }
    if (open_to) {
      // 'both' volunteers surface in either a paid or volunteer search.
      filter['engagement.open_to'] = open_to === 'paid'
        ? { $in: ['paid', 'both'] }
        : open_to === 'volunteer_only'
          ? { $in: ['volunteer_only', 'both'] }
          : open_to;
    }
    if (city) {
      filter['location.city'] = { $regex: escapeRegex(city), $options: 'i' };
    }
    if (skills) {
      const skillList = String(skills)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (skillList.length) {
        filter.skills = { $in: skillList.map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i')) };
      }
    }
    if (search) {
      const rx = { $regex: escapeRegex(search).slice(0, 200), $options: 'i' };
      const named = await User.find({ $or: [{ display_name: rx }, { username: rx }] }).select('_id').limit(200).lean();
      filter.$or = [{ headline: rx }, { bio: rx }, { skills: rx }, { user_id: { $in: named.map((u) => u._id) } }];
    }

    // People whose account was closed or suspended aren't listed.
    filter.user_id = { $nin: await User.find({ $or: [{ blocked: true }, { deleted_at: { $ne: null } }] }).distinct('_id') };
    const from = Math.max(0, parseInt(skip, 10) || 0);
    const size = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));

    // Build sort
    let sortOption = { rating: -1, review_count: -1 };
    if (sortBy === 'hours') {
      sortOption = { total_hours: -1 };
    } else if (sortBy === 'recent') {
      sortOption = { joined_date: -1 };
    }

    const volunteers = await VolunteerProfile.find(filter)
      .sort({ ...sortOption, _id: 1 })
      .skip(from)
      .limit(size)
      .populate('user_id', 'display_name username profile_picture avatar_url')
      .lean();

    // Remove sensitive fields; expose the employer-facing summary used by the
    // directory cards (full detail comes from GET /volunteers/:id).
    const volunteers_display = volunteers.map((v) => {
      const u = v.user_id && typeof v.user_id === 'object' ? v.user_id : null;
      return {
        id: v._id,
        user_id: u?._id || v.user_id,
        display_name: u?.display_name || u?.username || 'Volunteer',
        avatar_url: u?.profile_picture || u?.avatar_url || null,
        headline: v.headline || '',
        bio: v.bio,
        volunteering_type: v.volunteering_type,
        experience_level: v.experience_level,
        years_experience: v.years_experience,
        skills: v.skills,
        languages: v.languages,
        location: v.location,
        engagement: v.engagement,
        work_preferences: v.work_preferences,
        availability: v.availability,
        total_hours: v.total_hours,
        total_assignments: v.total_assignments,
        rating: v.rating,
        review_count: v.review_count,
        badges: v.badges,
        joined_date: v.joined_date,
      };
    });

    const total = await VolunteerProfile.countDocuments(filter);

    return res.status(200).json({
      success: true,
      volunteers: volunteers_display,
      total,
      skip: from,
      limit: size,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/:id
 * Get volunteer detail with full profile
 */
exports.getVolunteerDetail = async (req, res, next) => {
  try {
    const { id } = req.params;

    const volunteer = await VolunteerProfile.findById(id).lean();
    const own = !!volunteer && !!req.user && String(volunteer.user_id) === String(req.user.id);
    const user = volunteer && !volunteer.deleted_at && (await User.findById(volunteer.user_id).select('display_name username profile_picture blocked deleted_at').lean());
    if (!user || (!own && (volunteer.status !== 'active' || user.blocked || user.deleted_at))) {
      return res.status(404).json({ success: false, message: 'Volunteer not found', statusCode: 404 });
    }

    return res.status(200).json({
      success: true,
      volunteer: {
        ...(own ? volunteer : publicView(volunteer)),
        user: { _id: user._id, display_name: user.display_name || user.username, profile_picture: user.profile_picture },
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers
 * Register new volunteer profile
 * Body: { volunteering_type, bio, skills[], availablity: { days_per_week, hours_per_week } }
 */
exports.registerVolunteer = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const {
      volunteering_type,
      bio,
      skills = [],
      availability = {},
      headline,
      location = {},
      languages = [],
      experience_level,
      years_experience,
      engagement = {},
      work_preferences = {},
      links = {},
      contact = {},
      certifications = [],
    } = req.body;

    // Validate required fields
    if (!volunteering_type) {
      return res.status(400).json({
        success: false,
        message: 'Volunteering type is required',
        statusCode: 400,
      });
    }

    // Check if volunteer already registered
    const existing = await VolunteerProfile.findByUserId(userId);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'You already have a volunteer profile',
        statusCode: 409,
      });
    }

    // Check user is not blocked
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        statusCode: 404,
      });
    }

    if (user.blocked) {
      return res.status(403).json({
        success: false,
        message: 'Blocked users cannot register as volunteers',
        statusCode: 403,
      });
    }

    // Create volunteer profile
    const volunteerProfile = new VolunteerProfile({
      user_id: userId,
      volunteering_type,
      bio,
      skills: (Array.isArray(skills) ? skills : []).slice(0, 10), // Max 10 skills
      headline,
      location: {
        city: location.city || '',
        region: location.region || '',
        country: location.country || '',
      },
      languages: Array.isArray(languages) ? languages.slice(0, 15) : [],
      experience_level: experience_level || 'beginner',
      years_experience: years_experience || 0,
      engagement: {
        open_to: engagement.open_to || 'volunteer_only',
        expected_rate: engagement.expected_rate ?? null,
        rate_currency: engagement.rate_currency || 'USD',
        rate_period: engagement.rate_period || 'hour',
      },
      work_preferences: {
        remote: work_preferences.remote !== false,
        onsite: work_preferences.onsite !== false,
        willing_to_travel: work_preferences.willing_to_travel === true,
      },
      links: {
        portfolio_url: links.portfolio_url || '',
        linkedin_url: links.linkedin_url || '',
        resume_url: links.resume_url || '',
      },
      contact: {
        email: contact.email || '',
        phone: contact.phone || '',
        preferred_method: contact.preferred_method || 'inApp',
      },
      certifications: Array.isArray(certifications) ? certifications.slice(0, 20) : [],
      availability: {
        days_per_week: availability.days_per_week || 0,
        hours_per_week: availability.hours_per_week || 0,
        flexible_schedule: availability.flexible_schedule !== false,
        preferred_times: availability.preferred_times || [],
      },
    });

    await volunteerProfile.save();
    await require('../services/VolunteerProgramService')
      .creditPast(volunteerProfile)
      .catch((error) => winstonLogger.error('Past volunteer hours not counted', { userId, error: error.message }));

    winstonLogger.info('Volunteer registered', {
      userId,
      volunteering_type,
    });

    return res.status(201).json({
      success: true,
      volunteer: volunteerProfile,
      message: 'Volunteer profile created successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * PATCH /volunteers/:id
 * Update volunteer profile
 * Body: { bio, skills, availability, certifications }
 */
exports.updateVolunteerProfile = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const {
      bio,
      skills,
      availability,
      certifications,
      headline,
      location,
      languages,
      experience_level,
      years_experience,
      engagement,
      work_preferences,
      links,
      contact,
      volunteering_type,
    } = req.body;

    const volunteer = await VolunteerProfile.findById(id);

    if (!volunteer || volunteer.deleted_at) {
      return res.status(404).json({
        success: false,
        message: 'Volunteer not found',
        statusCode: 404,
      });
    }

    // Verify ownership
    if (volunteer.user_id.toString() !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update this profile',
        statusCode: 403,
      });
    }

    // Update allowed fields
    if (bio !== undefined) volunteer.bio = bio;
    if (skills !== undefined) volunteer.skills = (Array.isArray(skills) ? skills : []).slice(0, 10);
    if (volunteering_type !== undefined) volunteer.volunteering_type = volunteering_type;
    if (headline !== undefined) volunteer.headline = headline;
    if (experience_level !== undefined) volunteer.experience_level = experience_level;
    if (years_experience !== undefined) volunteer.years_experience = years_experience;
    if (languages !== undefined) volunteer.languages = Array.isArray(languages) ? languages.slice(0, 15) : [];
    if (location !== undefined) {
      volunteer.location = { ...volunteer.location?.toObject?.() ?? volunteer.location, ...location };
    }
    if (engagement !== undefined) {
      volunteer.engagement = { ...volunteer.engagement?.toObject?.() ?? volunteer.engagement, ...engagement };
    }
    if (work_preferences !== undefined) {
      volunteer.work_preferences = { ...volunteer.work_preferences?.toObject?.() ?? volunteer.work_preferences, ...work_preferences };
    }
    if (links !== undefined) {
      volunteer.links = { ...volunteer.links?.toObject?.() ?? volunteer.links, ...links };
    }
    if (contact !== undefined) {
      volunteer.contact = { ...volunteer.contact?.toObject?.() ?? volunteer.contact, ...contact };
    }
    if (availability !== undefined) {
      volunteer.availability = {
        ...(volunteer.availability?.toObject?.() ?? volunteer.availability),
        ...availability,
      };
    }
    if (certifications !== undefined) {
      volunteer.certifications = certifications;
    }

    await volunteer.save();

    winstonLogger.info('Volunteer profile updated', {
      volunteerId: id,
      userId,
    });

    return res.status(200).json({
      success: true,
      volunteer,
      message: 'Profile updated successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/:id/hours
 * Get volunteer's hours in a time period
 * Query params: startDate, endDate
 */
exports.getVolunteerHours = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { startDate, endDate } = req.query;

    const volunteer = await VolunteerProfile.findById(id).lean();

    if (!volunteer || volunteer.deleted_at) {
      return res.status(404).json({
        success: false,
        message: 'Volunteer not found',
        statusCode: 404,
      });
    }

    // Calculate hours in period
    let hoursInPeriod = volunteer.total_hours; // Default: all-time

    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);

      if (isNaN(start) || isNaN(end)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid date format',
          statusCode: 400,
        });
      }

      // Create VolunteerProfile instance to use method
      const volunteerInstance = new VolunteerProfile(volunteer);
      hoursInPeriod = volunteerInstance.getHoursInPeriod(start, end);
    }

    return res.status(200).json({
      success: true,
      volunteer_id: id,
      hours_all_time: volunteer.total_hours,
      hours_in_period: hoursInPeriod,
      total_assignments: volunteer.total_assignments,
      assignments_breakdown: {
        completed: volunteer.assignments.filter((a) => a.status === 'completed').length,
        in_progress: volunteer.assignments.filter((a) => a.status === 'in_progress').length,
        assigned: volunteer.assignments.filter((a) => a.status === 'assigned').length,
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/statistics
 * Get platform-wide volunteer statistics
 */
exports.getVolunteerStatistics = async (req, res, next) => {
  try {
    const statistics = await VolunteerService.getVolunteerStatistics();

    return res.status(200).json({
      success: true,
      statistics,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/:id/request-assignment
 * Request volunteer assignment from campaign (creator initiates)
 * Body: { title, description, required_skills[], estimated_hours, start_date, deadline }
 */
exports.createAssignmentRequest = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const creatorId = req.user.id;
    const {
      title,
      description,
      required_skills = [],
      estimated_hours,
      start_date,
      deadline,
      campaign_id,
    } = req.body;

    if (!campaign_id) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Campaign ID is required',
          details: { campaign_id: 'Campaign ID is required' },
        },
        statusCode: 400,
      });
    }

    const assignment = await VolunteerService.createAssignment({
      volunteer_id: volunteerId,
      campaign_id,
      creator_id: creatorId,
      title,
      description,
      required_skills,
      estimated_hours,
      start_date: new Date(start_date),
      deadline: new Date(deadline),
    });

    return res.status(201).json({
      success: true,
      assignment: {
        id: assignment._id,
        volunteer_id: assignment.volunteer_id,
        campaign_id: assignment.campaign_id,
        title: assignment.title,
        status: assignment.status,
        estimated_hours: assignment.estimated_hours,
        start_date: assignment.start_date,
        deadline: assignment.deadline,
      },
      message: 'Assignment request created successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/:id/accept
 * Accept volunteer assignment (volunteer accepts)
 * Body: { assignment_id }
 */
exports.acceptAssignmentNew = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const { assignment_id: assignmentId } = req.body;
    const userId = req.user.id;

    // Verify user owns this volunteer profile
    const volunteer = await VolunteerProfile.findById(volunteerId);
    if (!volunteer || volunteer.user_id.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Not authorized to accept assignments for this volunteer',
        },
        statusCode: 403,
      });
    }

    const assignment = await VolunteerService.acceptAssignment(assignmentId, volunteerId);

    return res.status(200).json({
      success: true,
      assignment: {
        id: assignment._id,
        status: assignment.status,
        accepted_at: assignment.timestamps_detailed.accepted_at,
        start_date: assignment.start_date,
        deadline: assignment.deadline,
      },
      message: 'Assignment accepted successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/:id/complete
 * Complete assignment with hours and notes
 * Body: { assignment_id, hours, notes }
 */
exports.completeTaskNew = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const { assignment_id: assignmentId, hours, notes } = req.body;
    const userId = req.user.id;

    // Verify user owns this volunteer profile
    const volunteer = await VolunteerProfile.findById(volunteerId);
    if (!volunteer || volunteer.user_id.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Not authorized to complete assignments for this volunteer',
        },
        statusCode: 403,
      });
    }

    const assignment = await VolunteerService.completeAssignment(
      assignmentId,
      volunteerId,
      hours,
      notes
    );

    return res.status(200).json({
      success: true,
      assignment: {
        id: assignment._id,
        status: assignment.status,
        actual_hours: assignment.actual_hours,
        completed_at: assignment.timestamps_detailed.completed_at,
      },
      message: 'Assignment completed successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/:id/review
 * Add review to completed assignment (creator reviews volunteer)
 * Body: { assignment_id, rating, comment }
 */
exports.addAssignmentReview = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const { assignment_id: assignmentId, rating, comment } = req.body;
    const creatorId = req.user.id;

    const assignment = await VolunteerService.addAssignmentReview(
      assignmentId,
      creatorId,
      rating,
      comment
    );

    return res.status(200).json({
      success: true,
      review: {
        assignment_id: assignment._id,
        rating: assignment.review.rating,
        comment: assignment.review.comment,
        reviewed_at: assignment.review.reviewed_at,
      },
      message: 'Review added successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/:id/hours
 * Get volunteer hours summary for period
 * Query params: period (all|year|month|week)
 */
exports.getVolunteerHoursNew = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const { period = 'all' } = req.query;

    const hoursSummary = await VolunteerService.getVolunteerHours(volunteerId, period);

    return res.status(200).json({
      success: true,
      ...hoursSummary,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/me/assignments
 * List the current user's volunteer assignments (their invite inbox).
 * Query params: status (requested|accepted|in_progress|completed|cancelled|rejected)
 */
exports.listMyAssignments = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { status } = req.query;

    const result = await VolunteerService.listVolunteerAssignments(userId, { status });

    return res.status(200).json({
      success: true,
      volunteer_id: result.volunteer_id,
      assignments: result.assignments,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/me/sent-assignments
 * List assignments the current user has sent as a campaign owner/employer.
 * Query params: status, campaign_id
 */
exports.listSentAssignments = async (req, res, next) => {
  try {
    const creatorId = req.user.id;
    const { status, campaign_id } = req.query;

    const result = await VolunteerService.listCreatorAssignments(creatorId, { status, campaign_id });

    return res.status(200).json({
      success: true,
      assignments: result.assignments,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/:id/decline
 * Volunteer declines an assignment invite (requested -> rejected)
 * Body: { assignment_id, reason }
 */
exports.declineAssignmentNew = async (req, res, next) => {
  try {
    const { id: volunteerId } = req.params;
    const { assignment_id: assignmentId, reason } = req.body;
    const userId = req.user.id;

    // Verify user owns this volunteer profile
    const volunteer = await VolunteerProfile.findById(volunteerId);
    if (!volunteer || volunteer.user_id.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Not authorized to decline assignments for this volunteer',
        },
        statusCode: 403,
      });
    }

    const assignment = await VolunteerService.declineAssignment(assignmentId, volunteerId, reason);

    return res.status(200).json({
      success: true,
      assignment: {
        id: assignment._id,
        status: assignment.status,
        rejection_reason: assignment.rejection_reason,
      },
      message: 'Assignment declined',
    });
  } catch (error) {
    return next(error);
  }
};
