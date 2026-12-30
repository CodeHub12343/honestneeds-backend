/**
 * What each sharer is owed, worked out one campaign at a time.
 *
 * Every campaign's owner pays their own sharers, so money owed by one campaign
 * can never cover another. All balances, claims and settlements use this file.
 *
 *   owed   rewards earned and not yet settled
 *   paid   rewards settled
 *   sent   what owners say they've paid, from claims
 *   open   asked for and still waiting (including claims being questioned)
 *
 * Someone may ask for part of what they're owed, so `sent` can run ahead of
 * `paid` until it covers a whole reward. The difference is `partly`.
 */
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const ShareWithdrawal = require('../models/ShareWithdrawal');
const Campaign = require('../models/Campaign');

const OWED = ['owed', 'approved'];
const OPEN = ['pending', 'disputed'];
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const keyOf = (id) => String(id?._id || id);

async function byCampaign(userId, { session = null, campaignId = null } = {}) {
  const match = { supporter_id: oid(userId), transaction_type: 'share_reward' };
  if (campaignId) match.campaign_id = oid(campaignId);
  const [rewards, claims] = await Promise.all([
    Transaction.find({ ...match, status: { $in: [...OWED, 'paid', 'pending_hold'] } })
      .select('campaign_id amount_cents status created_at')
      .sort({ created_at: 1 })
      .session(session)
      .lean(),
    ShareWithdrawal.find({ user_id: oid(userId) })
      .select('campaign_withdrawals amount_requested status')
      .session(session)
      .lean(),
  ]);

  const rows = new Map();
  const row = (id) => {
    const key = keyOf(id);
    if (!rows.has(key)) rows.set(key, { campaign_id: key, owed: 0, paid: 0, held: 0, sent: 0, open: 0 });
    return rows.get(key);
  };
  for (const r of rewards) {
    const to = row(r.campaign_id);
    if (r.status === 'paid') to.paid += r.amount_cents;
    else if (r.status === 'pending_hold') to.held += r.amount_cents;
    else to.owed += r.amount_cents;
  }
  // Claims from before slices existed can't be tied to a campaign.
  let loose = 0;
  for (const c of claims) {
    const slices = c.campaign_withdrawals || [];
    if (!slices.length && ['pending', 'processing', 'completed'].includes(c.status)) loose += c.amount_requested || 0;
    const closed = ['failed', 'cancelled'].includes(c.status);
    for (const s of slices) {
      if (campaignId && keyOf(s.campaign_id) !== String(campaignId)) continue;
      if (s.status === 'paid') row(s.campaign_id).sent += s.amount_cents;
      else if (OPEN.includes(s.status || 'pending') && !closed) row(s.campaign_id).open += s.amount_cents;
    }
  }
  for (const r of rows.values()) {
    r.partly = Math.max(0, r.sent - r.paid);
    r.available = Math.max(0, r.owed - r.partly - r.open);
  }
  return { rows: [...rows.values()], loose: campaignId ? 0 : loose };
}

async function totals(userId, campaignId = null) {
  const { rows, loose } = await byCampaign(userId, { campaignId });
  const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
  return {
    total_earned_cents: sum('owed') + sum('paid') + sum('held'),
    pending_cents: sum('held'),
    cleared_cents: sum('owed'),
    paid_cents: sum('paid'),
    withdrawn_cents: sum('sent'),
    reserved_cents: sum('open'),
    available_cents: Math.max(0, sum('available') - loose),
  };
}

/** Marks rewards settled once what's been sent covers them in full, oldest first. */
async function settle(userId, campaignId) {
  const { rows } = await byCampaign(userId, { campaignId });
  let left = rows[0]?.partly || 0;
  let settled = 0;
  if (left > 0) {
    const owed = await Transaction.find({
      supporter_id: userId,
      campaign_id: campaignId,
      transaction_type: 'share_reward',
      status: { $in: OWED },
    }).sort({ created_at: 1 });
    for (const reward of owed) {
      if (reward.amount_cents > left) break;
      const done = await Transaction.updateOne({ _id: reward._id, status: { $in: OWED } }, { $set: { status: 'paid' } });
      if (!done.modifiedCount) continue;
      left -= reward.amount_cents;
      settled += reward.amount_cents;
    }
  }
  if (settled > 0) await Campaign.updateOne({ _id: campaignId }, { $inc: { 'metrics.total_share_rewards_pending': -settled } });
  return settled;
}

/** Works out a claim's status from its slices. */
function statusOf(slices) {
  if (slices.some((s) => OPEN.includes(s.status || 'pending'))) return slices.some((s) => s.status === 'paid') ? 'processing' : 'pending';
  return slices.some((s) => s.status === 'paid') ? 'completed' : 'cancelled';
}

async function refreshClaim(id) {
  const claim = await ShareWithdrawal.findById(id);
  if (!claim || !claim.campaign_withdrawals.length) return claim;
  const status = statusOf(claim.campaign_withdrawals);
  const kept = claim.campaign_withdrawals.filter((s) => s.status !== 'cancelled').reduce((n, s) => n + s.amount_cents, 0);
  const set = { status };
  // A cancelled claim keeps its amount, so people can still see what it was for.
  if (kept > 0) set.amount_requested = kept;
  set.amount_paid = claim.campaign_withdrawals.filter((s) => s.status === 'paid').reduce((n, s) => n + s.amount_cents, 0);
  if (status === 'completed' && !claim.completed_at) set.completed_at = new Date();
  return ShareWithdrawal.findByIdAndUpdate(id, { $set: set }, { new: true });
}

/** After a reward is taken back, no open claim may ask for more than is still owed. */
async function trimClaims(userId, campaignId) {
  const { rows } = await byCampaign(userId, { campaignId });
  const r = rows[0];
  let over = r ? r.open - Math.max(0, r.owed - r.partly) : 0;
  if (over <= 0) return 0;
  const cut = over;
  const claims = await ShareWithdrawal.find({
    user_id: userId,
    campaign_withdrawals: { $elemMatch: { campaign_id: campaignId, status: { $in: OPEN } } },
  }).sort({ requested_at: -1 });
  for (const claim of claims) {
    for (const slice of claim.campaign_withdrawals) {
      if (over <= 0) break;
      if (keyOf(slice.campaign_id) !== String(campaignId) || !OPEN.includes(slice.status)) continue;
      const take = Math.min(over, slice.amount_cents);
      over -= take;
      const change =
        take === slice.amount_cents
          ? { 'campaign_withdrawals.$.status': 'cancelled', 'campaign_withdrawals.$.cancelled_at': new Date() }
          : { 'campaign_withdrawals.$.amount_cents': slice.amount_cents - take };
      await ShareWithdrawal.updateOne(
        { _id: claim._id, campaign_withdrawals: { $elemMatch: { _id: slice._id, status: { $in: OPEN } } } },
        { $set: change }
      );
    }
    await refreshClaim(claim._id);
    if (over <= 0) break;
  }
  return cut;
}

module.exports = { byCampaign, totals, settle, trimClaims, refreshClaim, OPEN };
