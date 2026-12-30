const crypto = require('crypto');
const Campaign = require('../models/Campaign');
const winstonLogger = require('./winstonLogger');

/**
 * Counts someone opening a campaign, once every half hour each. Who they are is
 * only ever held in memory, scrambled, and is forgotten after that.
 */
const WAIT = 30 * 60 * 1000;
const MOST = 50000;
const NOT_PEOPLE = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|headless|lighthouse|node|axios|undici|curl|python|wget/i;
const seen = new Map();

function firstLook(key) {
  const now = Date.now();
  const last = seen.get(key);
  if (last && now - last < WAIT) return false;
  if (seen.size >= MOST) {
    for (const [k, at] of seen) if (now - at >= WAIT) seen.delete(k);
    if (seen.size >= MOST) seen.clear();
  }
  seen.set(key, now);
  return true;
}

/** Whether this is a real person opening something for the first time in a while. */
function countLook(id, req) {
  const agent = req.headers['user-agent'] || '';
  if (!agent || NOT_PEOPLE.test(agent)) return false;
  const who = req.user?.id || `${req.ip}|${agent}`;
  return firstLook(crypto.createHash('sha256').update(`${id}|${who}`).digest('base64'));
}
module.exports.countLook = countLook;

/** @returns {Promise<boolean>} whether it counted */
module.exports.countView = async function countView(campaign, req) {
  try {
    if (campaign.status !== 'active') return false;
    if (req.user && String(campaign.creator_id) === String(req.user.id)) return false;
    if (!countLook(campaign._id, req)) return false;

    await Campaign.updateOne({ _id: campaign._id }, { $inc: { view_count: 1 } });
    // So a paid plan can show how many people it brought
    if (campaign.is_boosted) await require('../models/CampaignBoost').recordBoostEvent(campaign._id, 'view');
    return true;
  } catch (error) {
    winstonLogger.warn('A campaign view wasn’t counted', { error: error.message, campaignId: String(campaign._id) });
    return false;
  }
};
