const { logger } = require('../utils/logger');
const volunteerService = require('../services/VolunteerService');
const { resolveCampaignObjectId } = require('../utils/resolveCampaign');
const {
  validateCreateVolunteerOffer,
  validateGetCampaignVolunteers,
  validateGetVolunteerOffer,
  validateAcceptVolunteerOffer,
  validateDeclineVolunteerOffer,
  validateCompleteVolunteerOffer,
  validateGetMyOffers,
  validateGetVolunteerMetrics,
  validateAddVolunteerReview,
  validateAddVolunteerFeedback,
} = require('../validators/volunteerValidators');

/**
 * POST /volunteers/offers
 * Create new volunteer offer
 */
exports.createOffer = async (req, res, next) => {
  try {
    const volunteerId = req.user.id;
    const validation = validateCreateVolunteerOffer(req.body);
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const campaignId = await resolveCampaignObjectId(validation.data.campaignId);
    if (!campaignId) return res.status(404).json({ success: false, message: 'We couldn’t find that campaign' });
    const offer = await volunteerService.createOffer(volunteerId, campaignId, validation.data);
    const transformedOffer = volunteerService.transformOfferForAPI(offer, req.user.id);
    
    return res.status(201).json({
      success: true,
      data: transformedOffer,
      message: 'Volunteer offer created successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /campaigns/:id/volunteer-offers
 * Get volunteer offers for a campaign
 */
exports.getCampaignOffers = async (req, res, next) => {
  try {
    const validation = validateGetCampaignVolunteers({
      campaignId: req.params.id,
      ...req.query,
    });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    // The route param may be a Mongo _id or the human campaign_id (CAMP-…).
    // VolunteerOffer.campaign_id stores the ObjectId, so pass the resolved form
    // rather than letting a human ref reach the query as a CastError.
    const campaignObjectId = await resolveCampaignObjectId(validation.data.campaignId);
    if (!campaignObjectId) {
      return res.status(404).json({
        success: false,
        error: 'CAMPAIGN_NOT_FOUND',
        message: 'Campaign not found',
      });
    }

    const result = await volunteerService.getCampaignOffers(campaignObjectId, validation.data);
    const transformedData = result.data.map(offer => volunteerService.transformOfferForAPI(offer, req.user.id));
    
    return res.status(200).json({
      success: true,
      data: transformedData,
      pagination: result.pagination,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/offers/:offerId
 * Get volunteer offer detail
 */
exports.getOfferDetail = async (req, res, next) => {
  try {
    const validation = validateGetVolunteerOffer({ offerId: req.params.offerId });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.getOfferDetail(validation.data.offerId, req.user.id, !!req.user.roles?.includes('admin'));
    const transformedOffer = volunteerService.transformOfferForAPI(offer, req.user.id);
    
    return res.status(200).json({
      success: true,
      data: transformedOffer,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * PATCH /volunteers/offers/:offerId/accept
 * Accept volunteer offer
 */
exports.acceptOffer = async (req, res, next) => {
  try {
    const validation = validateAcceptVolunteerOffer({ ...req.body, offerId: req.params.offerId });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.acceptOffer(
      validation.data.offerId,
      req.user.id,
      validation.data.notes
    );
    const transformedOffer = volunteerService.transformOfferForAPI(offer, req.user.id);
    
    return res.status(200).json({
      success: true,
      data: transformedOffer,
      message: 'Volunteer offer accepted successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * PATCH /volunteers/offers/:offerId/decline
 * Decline volunteer offer
 */
exports.declineOffer = async (req, res, next) => {
  try {
    const validation = validateDeclineVolunteerOffer({ ...req.body, offerId: req.params.offerId });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.declineOffer(
      validation.data.offerId,
      req.user.id,
      validation.data.reason
    );
    const transformedOffer = volunteerService.transformOfferForAPI(offer, req.user.id);
    
    return res.status(200).json({
      success: true,
      data: transformedOffer,
      message: 'Volunteer offer declined successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * PATCH /volunteers/offers/:offerId/complete
 * Complete volunteer offer
 */
exports.completeOffer = async (req, res, next) => {
  try {
    const validation = validateCompleteVolunteerOffer({ ...req.body, offerId: req.params.offerId });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.completeOffer(
      validation.data.offerId,
      req.user.id,
      validation.data.actualHours,
      validation.data.notes
    );
    const transformedOffer = volunteerService.transformOfferForAPI(offer, req.user.id);
    
    return res.status(200).json({
      success: true,
      data: transformedOffer,
      message: 'Volunteer offer completed successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/my-offers
 * Get current user's volunteer offers
 */
exports.getMyOffers = async (req, res, next) => {
  try {
    const validation = validateGetMyOffers(req.query);
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const result = await volunteerService.getMyOffers(req.user.id, validation.data);
    return res.status(200).json({
      success: true,
      data: result.data.map((offer) => volunteerService.transformOfferForAPI(offer, req.user.id)),
      pagination: result.pagination,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /campaigns/:id/volunteer-metrics
 * Get volunteer metrics for campaign
 */
exports.getVolunteerMetrics = async (req, res, next) => {
  try {
    const validation = validateGetVolunteerMetrics({ campaignId: req.params.id });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const metrics = await volunteerService.getVolunteerMetrics(validation.data.campaignId);
    return res.status(200).json({
      success: true,
      data: metrics,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/offers/:id/review
 * Add review to completed offer
 */
exports.addReview = async (req, res, next) => {
  try {
    const validation = validateAddVolunteerReview({ ...req.body, offerId: req.params.id });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.addReview(
      validation.data.offerId,
      req.user.id,
      { rating: validation.data.rating, comment: validation.data.comment }
    );
    return res.status(200).json({
      success: true,
      data: offer,
      message: 'Review added successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /volunteers/offers/:id/feedback
 * Add feedback to completed offer
 */
exports.addFeedback = async (req, res, next) => {
  try {
    const validation = validateAddVolunteerFeedback({ ...req.body, offerId: req.params.id });
    if (!validation.success) {
      return res.status(400).json(validation);
    }

    const offer = await volunteerService.addFeedback(
      validation.data.offerId,
      req.user.id,
      validation.data
    );
    return res.status(200).json({
      success: true,
      data: offer,
      message: 'Feedback added successfully',
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /volunteers/statistics
 * Get platform volunteer statistics
 */
exports.getPlatformStatistics = async (req, res, next) => {
  try {
    const stats = await volunteerService.getPlatformStatistics();
    return res.status(200).json({
      success: true,
      data: stats,
    });
  } catch (error) {
    return next(error);
  }
};
