const Campaign = require('../models/Campaign');
const BusinessProfile = require('../models/BusinessProfile');
const winstonLogger = require('../utils/winstonLogger');

/**
 * Nobody should be able to give to someone who can't sign in to receive it, so
 * an account that is closed or suspended takes its live campaigns with it. They
 * are paused, not ended: the owner can start them again if they come back. Their
 * business is hidden too, along with its jobs and giveaways.
 *
 * @returns {Promise<number>} how many were paused
 */
module.exports.pauseCampaignsOf = async function pauseCampaignsOf(userId) {
  const { modifiedCount } = await Campaign.updateMany({ creator_id: userId, status: 'active' }, { $set: { status: 'paused', paused_at: new Date() } });
  if (modifiedCount) winstonLogger.info('Campaigns paused with their owner’s account', { userId: String(userId), count: modifiedCount });
  await BusinessProfile.updateMany({ user_id: userId, status: 'active' }, { $set: { status: 'hidden', hidden_with_account: true } });
  await BusinessProfile.updateMany(
    { user_id: userId, status: 'suspended', status_before_suspension: { $ne: 'hidden' } },
    { $set: { status_before_suspension: 'hidden', hidden_with_account: true } }
  );
  return modifiedCount;
};

/**
 * Their business comes back when they do. Campaigns stay paused: only the owner
 * knows whether each one is still needed, and starting one gives back its lost days.
 */
module.exports.bringBackBusinessOf = async function bringBackBusinessOf(user) {
  if (user.blocked || user.deleted_at) return;
  const theirs = { user_id: user._id, hidden_with_account: true };
  await BusinessProfile.updateMany({ ...theirs, status: 'hidden' }, { $set: { status: 'active', hidden_with_account: false } });
  await BusinessProfile.updateMany({ ...theirs, status: 'suspended' }, { $set: { status_before_suspension: 'active', hidden_with_account: false } });
};
