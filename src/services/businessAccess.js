const BusinessProfile = require('../models/BusinessProfile');

/** Businesses the public shouldn't see: hidden, suspended or closed. Their jobs and giveaways go with them. */
const outOfSight = () => BusinessProfile.find({ $or: [{ status: { $ne: 'active' } }, { deleted_at: { $ne: null } }] }).distinct('_id');

const isInSight = async (businessId) => !!(await BusinessProfile.exists({ _id: businessId, status: 'active', deleted_at: null }));

/** Words someone typed, as a safe search that also finds part of a word. */
function lookFor(typed, fields) {
  const words = String(typed ?? '')
    .trim()
    .slice(0, 100)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  return words.map((word) => {
    const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    return { $or: fields.map((field) => ({ [field]: re })) };
  });
}

/** Pictures only ever come from our own uploads. */
const isOurPicture = (url) => typeof url === 'string' && url.startsWith(`https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`);

module.exports = { outOfSight, isInSight, lookFor, isOurPicture };
