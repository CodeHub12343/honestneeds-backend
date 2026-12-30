const Campaign = require('../models/Campaign');
const { looksLikeObjectId } = require('./resolveCampaign');
const { authMiddleware, optionalAuthMiddleware } = require('../middleware/authMiddleware');

/**
 * Who may open a campaign. Everything under /campaigns/:id passes through here,
 * so a draft, a deleted campaign or one that was turned down can't be read
 * through one address after being hidden at another.
 */
const FIELDS = 'creator_id status is_deleted moderation.review_status';
const isRef = (ref) => looksLikeObjectId(ref) || /^CAMP-/i.test(ref);

const find = (ref) => Campaign.findOne(looksLikeObjectId(ref) ? { _id: ref } : { campaign_id: ref }).select(FIELDS).lean();

const isAdmin = (user) => Array.isArray(user?.roles) && user.roles.includes('admin');
const isOwner = (user, campaign) => !!user && String(campaign.creator_id) === String(user.id);

const notFound = (res) => res.status(404).json({ success: false, message: 'Campaign not found' });

/** Works out who is asking without turning anyone away. */
const whoIsAsking = (req) =>
  req.headers.authorization ? new Promise((done) => optionalAuthMiddleware(req, {}, done)) : Promise.resolve();

async function campaignGate(req, res, next) {
  const ref = String(req.params.campaignRef || '');
  if (!isRef(ref)) return next();
  try {
    const [campaign] = await Promise.all([find(ref), whoIsAsking(req)]);
    if (!campaign || campaign.is_deleted) return notFound(res);

    if (!isOwner(req.user, campaign) && !isAdmin(req.user)) {
      if (campaign.status === 'draft') return notFound(res);
      // Someone who has already given can still finish what they started, so
      // only reading is refused here.
      const turnedDown = ['rejected', 'cancelled'].includes(campaign.status) || campaign.moderation?.review_status === 'rejected';
      if (turnedDown && req.method === 'GET') return notFound(res);
    }
    req.campaignAccess = { ref, campaign };
    return next();
  } catch (error) {
    return next(error);
  }
}

/** For figures only the organizer (or staff) should see. */
function ownerOnly(req, res, next) {
  authMiddleware(req, res, async (error) => {
    if (error) return next(error);
    try {
      const ref = String(req.params.id || req.params.campaignId || '');
      if (!isRef(ref)) return notFound(res);
      const campaign = req.campaignAccess?.ref === ref ? req.campaignAccess.campaign : await find(ref);
      if (!campaign || campaign.is_deleted) return notFound(res);
      if (!isOwner(req.user, campaign) && !isAdmin(req.user))
        return res.status(403).json({ success: false, message: 'Only the organizer can see this' });
      return next();
    } catch (err) {
      return next(err);
    }
  });
}

module.exports = { campaignGate, ownerOnly };
