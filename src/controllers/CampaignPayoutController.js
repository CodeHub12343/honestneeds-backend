/**
 * Paying sharers.
 *
 * A campaign's owner sends the money themselves, then marks it paid here. Each
 * request covers one or more campaigns; an owner only ever sees their own part
 * of it. Balances come from SharerLedger.
 */
const mongoose = require('mongoose');
const ShareWithdrawal = require('../models/ShareWithdrawal');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const PaymentMethod = require('../models/PaymentMethod');
const NotificationDispatcher = require('../services/NotificationDispatcher');
const Transaction = require('../models/Transaction');
const { ShareRecord } = require('../models/Share');
const AuditLog = require('../models/AuditLog');
const CreatorReliabilityService = require('../services/CreatorReliabilityService');
const SharerLedger = require('../services/SharerLedger');
const { maybeDecrypt } = require('../utils/fieldEncryption');
const { logger } = require('../utils/logger');

const DAY = 24 * 60 * 60 * 1000;
const PERSON = 'display_name username avatar_url';
const dollars = (c) => `$${((c || 0) / 100).toFixed(2)}`;
const isId = (id) => /^[0-9a-fA-F]{24}$/.test(String(id));

class Problem extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Runs a handler and turns anything thrown into a plain answer. */
const answer = (name, work) => async (req, res) => {
  try {
    const data = await work(req);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    if (error instanceof Problem) return res.status(error.status).json({ success: false, error: error.code, message: error.message });
    logger.error(`${name} failed: ${error?.stack || error}`);
    return res.status(500).json({ success: false, error: 'SOMETHING_WENT_WRONG', message: 'That didn’t work. Try again in a moment.' });
  }
};

async function ownCampaign(req) {
  const { campaignId } = req.params;
  const campaign = isId(campaignId) && (await Campaign.findOne({ _id: campaignId, creator_id: req.user._id }).select('title share_config'));
  if (!campaign) throw new Problem(404, 'CAMPAIGN_NOT_FOUND', 'We couldn’t find that campaign.');
  return campaign;
}

const personOf = (user) => ({
  id: user?._id || null,
  name: user?.display_name || user?.username || null,
  username: user?.username || null,
  avatar_url: user?.avatar_url || null,
});

/** Every time an owner is shown a full bank number, it's written down. */
async function noteBankView(req, count) {
  if (!count) return;
  try {
    await AuditLog.createLog({
      admin_id: req.user._id,
      action_type: 'payout.bank_details_revealed',
      entity_type: 'ShareWithdrawal',
      description: `Creator viewed full bank details for ${count} sharer payout(s)`,
      ip_address: req.ip,
      user_agent: req.headers?.['user-agent'],
      status: 'success',
      metadata: { campaign_id: req.params.campaignId, revealed_count: count },
    });
  } catch (error) {
    logger.error(`bank view log failed: ${error?.message}`);
  }
}

/** The account to pay: the one they chose, or their main one if they've since removed it. */
async function accountsFor(claims) {
  const chosen = await PaymentMethod.find({ _id: { $in: claims.map((c) => c.payment_method_id).filter(Boolean) }, deleted_at: null });
  const byId = new Map(chosen.map((m) => [String(m._id), m]));
  const gone = claims.filter((c) => !byId.has(String(c.payment_method_id)));
  const spare = gone.length
    ? await PaymentMethod.find({ user_id: { $in: gone.map((c) => c.user_id?._id).filter(Boolean) }, deleted_at: null, status: { $in: ['active', 'pending_verification'] } }).sort({
        is_primary: -1,
        created_at: -1,
      })
    : [];
  return (claim) => byId.get(String(claim.payment_method_id)) || spare.find((m) => String(m.user_id) === String(claim.user_id?._id)) || null;
}

const accountView = (m) =>
  m && {
    type: m.type,
    display_name: m.display_name,
    bank_account_holder: m.bank_account_holder,
    bank_name: m.bank_name,
    bank_account_type: m.bank_account_type,
    bank_account_last_four: m.bank_account_last_four,
    bank_account_number: maybeDecrypt(m.bank_account_number) || null,
    bank_routing_number_last_four: m.bank_routing_number_last_four,
    bank_routing_number: maybeDecrypt(m.bank_routing_number) || null,
    mobile_number: m.mobile_number,
    mobile_country_code: m.mobile_country_code,
    mobile_money_provider: m.mobile_money_provider,
    card_last_four: m.card_last_four,
    card_brand: m.card_brand,
  };

/** Changes this campaign's part of a request, only if it's still in one of the given states. */
async function changePart(campaign, withdrawalId, from, set) {
  const claim = await ShareWithdrawal.findOneAndUpdate(
    { withdrawal_id: String(withdrawalId), campaign_withdrawals: { $elemMatch: { campaign_id: campaign._id, status: { $in: from } } } },
    { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`campaign_withdrawals.$.${k}`, v])) },
    { new: true }
  );
  const part = claim?.campaign_withdrawals.find((s) => String(s.campaign_id) === String(campaign._id));
  if (claim) return { claim, part };
  const now = await ShareWithdrawal.findOne({ withdrawal_id: String(withdrawalId), 'campaign_withdrawals.campaign_id': campaign._id }).lean();
  const status = now?.campaign_withdrawals.find((s) => String(s.campaign_id) === String(campaign._id))?.status;
  if (!status) throw new Problem(404, 'WITHDRAWAL_NOT_FOUND', 'We couldn’t find that request.');
  const why = {
    paid: 'This has already been marked as paid.',
    cancelled: 'They’ve taken this request back, so there’s nothing to pay.',
    disputed: 'You’ve already questioned this one.',
    pending: 'This request is already waiting to be paid.',
  };
  throw new Problem(409, `ALREADY_${status.toUpperCase()}`, why[status]);
}

async function tell(message) {
  try {
    await NotificationDispatcher.notify(message);
  } catch (error) {
    logger.error(`payout notice failed: ${error?.message}`);
  }
}

const CampaignPayoutController = {
  /** What sharers have asked this campaign for. `actionable` leaves out what's settled. */
  getCampaignPayoutRequests: answer('getCampaignPayoutRequests', async (req) => {
    const campaign = await ownCampaign(req);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const wanted = { actionable: SharerLedger.OPEN, pending: ['pending'], disputed: ['disputed'], paid: ['paid'], completed: ['paid'], cancelled: ['cancelled'] }[
      req.query.status || 'actionable'
    ];
    const query = { campaign_withdrawals: { $elemMatch: { campaign_id: campaign._id, ...(wanted && { status: { $in: wanted } }) } } };
    if (wanted === SharerLedger.OPEN) query.status = { $nin: ['failed', 'cancelled'] };
    const [total, claims] = await Promise.all([
      ShareWithdrawal.countDocuments(query),
      ShareWithdrawal.find(query)
        .populate('user_id', PERSON)
        .sort(wanted === SharerLedger.OPEN ? { requested_at: 1 } : { requested_at: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);
    const accountOf = await accountsFor(claims);
    let shown = 0;
    const withdrawals = claims.map((c) => {
      const part = c.campaign_withdrawals.find((s) => String(s.campaign_id) === String(campaign._id));
      const status = part.status || 'pending';
      // Details are only needed while there's something to pay.
      const account = SharerLedger.OPEN.includes(status) ? accountView(accountOf(c)) : c.payment_type ? { type: c.payment_type } : null;
      if (account?.bank_account_number || account?.bank_routing_number) shown += 1;
      return {
        id: c.withdrawal_id,
        campaign_id: String(campaign._id),
        amount: part.amount_cents / 100,
        amount_cents: part.amount_cents,
        status,
        slice_status: status,
        slice_paid_at: part.paid_at || null,
        slice_reference: part.transaction_reference || null,
        slice_proof_url: part.payment_proof_url || null,
        slice_received_at: part.received_at || null,
        slice_reminder_count: part.reminder_count || 0,
        dispute_reason: status === 'disputed' ? part.dispute_reason || null : null,
        disputed_at: status === 'disputed' ? part.disputed_at || null : null,
        requested_at: c.requested_at,
        sharer: personOf(c.user_id),
        payment_method: account,
      };
    });
    await noteBankView(req, shown);
    return {
      campaign: { id: campaign._id, title: campaign.title },
      withdrawals,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  }),

  /** The owner has sent the money. */
  markPayoutAsPaid: answer('markPayoutAsPaid', async (req) => {
    const campaign = await ownCampaign(req);
    const { withdrawalId } = req.params;
    const expected = parseInt(req.body.amount_cents, 10);
    if (Number.isFinite(expected)) {
      const now = await ShareWithdrawal.findOne({ withdrawal_id: String(withdrawalId), 'campaign_withdrawals.campaign_id': campaign._id }).lean();
      const part = now?.campaign_withdrawals.find((s) => String(s.campaign_id) === String(campaign._id));
      if (part && SharerLedger.OPEN.includes(part.status) && part.amount_cents !== expected)
        throw new Problem(409, 'AMOUNT_CHANGED', `This is now ${dollars(part.amount_cents)}, because a gift was given back. Refresh the page before you mark it paid.`);
    }
    const set = {
      status: 'paid',
      paid_at: new Date(),
      paid_by: req.user._id,
      transaction_reference: String(req.body.transaction_id || '').trim().slice(0, 120) || null,
    };
    if (req.file?.image_url) set.payment_proof_url = req.file.image_url;
    const { claim, part } = await changePart(campaign, withdrawalId, SharerLedger.OPEN, set);
    await SharerLedger.settle(claim.user_id, campaign._id);
    const fresh = await SharerLedger.refreshClaim(claim._id);
    await CreatorReliabilityService.recordPaid(req.user._id, claim.requested_at, part.paid_at, part.amount_cents);
    await tell({
      userId: claim.user_id,
      type: 'payout_sent',
      data: { campaign_id: campaign._id, campaign_title: campaign.title, withdrawal_id: claim.withdrawal_id, slice_amount_cents: part.amount_cents },
      overrides: {
        title: `${dollars(part.amount_cents)} is on its way`,
        message: `The owner of “${campaign.title}” says they’ve paid you. Check your account, then tell us it arrived.`,
        action_url: '/wallet',
        color: 'success',
      },
    });
    return { withdrawal_id: claim.withdrawal_id, slice_status: 'paid', slice_amount_cents: part.amount_cents, status: fresh.status, fully_paid: fresh.status === 'completed' };
  }),

  getPayoutSummary: answer('getPayoutSummary', async (req) => {
    const campaign = await ownCampaign(req);
    const parts = await ShareWithdrawal.aggregate([
      { $match: { 'campaign_withdrawals.campaign_id': campaign._id } },
      { $unwind: '$campaign_withdrawals' },
      { $match: { 'campaign_withdrawals.campaign_id': campaign._id } },
      { $group: { _id: { $ifNull: ['$campaign_withdrawals.status', 'pending'] }, count: { $sum: 1 }, cents: { $sum: '$campaign_withdrawals.amount_cents' } } },
    ]);
    const of = (status) => {
      const p = parts.find((x) => x._id === status);
      return { count: p?.count || 0, amount: (p?.cents || 0) / 100 };
    };
    const summary = { pending: of('pending'), disputed: of('disputed'), paid: of('paid'), cancelled: of('cancelled') };
    const config = campaign.share_config || {};
    const budget = config.total_budget || 0;
    const left = config.committed_budget_remaining ?? Math.max(0, budget - (config.committed_total || 0));
    return {
      campaign: { id: campaign._id, title: campaign.title },
      summary,
      ledger: {
        declared_budget: budget / 100,
        funded_remaining: left / 100,
        owed_now: summary.pending.amount,
        on_hold: summary.disputed.amount,
        paid_via_payouts: summary.paid.amount,
      },
    };
  }),

  /** Everyone waiting to be paid, across all of an owner's campaigns. Oldest first. */
  getCreatorOwedPayouts: answer('getCreatorOwedPayouts', async (req) => {
    const campaigns = await Campaign.find({ creator_id: req.user._id }).select('title').lean();
    const titles = new Map(campaigns.map((c) => [String(c._id), c.title]));
    const claims = titles.size
      ? await ShareWithdrawal.find({
          campaign_withdrawals: { $elemMatch: { campaign_id: { $in: campaigns.map((c) => c._id) }, status: 'pending' } },
          status: { $nin: ['failed', 'cancelled'] },
        })
          .populate('user_id', PERSON)
          .sort({ requested_at: 1 })
          .lean()
      : [];
    const items = claims.flatMap((c) =>
      c.campaign_withdrawals
        .filter((s) => (s.status || 'pending') === 'pending' && titles.has(String(s.campaign_id)))
        .map((s) => ({
          withdrawal_id: c.withdrawal_id,
          campaign_id: String(s.campaign_id),
          campaign_title: titles.get(String(s.campaign_id)),
          amount: s.amount_cents / 100,
          amount_cents: s.amount_cents,
          requested_at: c.requested_at,
          age_days: Math.floor((Date.now() - new Date(c.requested_at).getTime()) / DAY),
          reminder_count: s.reminder_count || 0,
          sharer: personOf(c.user_id),
          payment_method: { type: c.payment_type },
        }))
    );
    return { total_owed: items.reduce((n, i) => n + i.amount_cents, 0) / 100, count: items.length, items };
  }),

  /** What a sharer did to earn it, so an owner can check before paying. */
  getSharerTracking: answer('getSharerTracking', async (req) => {
    const campaign = await ownCampaign(req);
    const { sharerId } = req.params;
    if (!isId(sharerId)) throw new Problem(404, 'SHARER_NOT_FOUND', 'We couldn’t find that person.');
    const sharer = new mongoose.Types.ObjectId(sharerId);
    const [user, shares, rewards] = await Promise.all([
      User.findById(sharer).select(PERSON).lean(),
      ShareRecord.find({ campaign_id: campaign._id, supporter_id: sharer }).sort({ created_at: -1 }).lean(),
      Transaction.find({ campaign_id: campaign._id, supporter_id: sharer, transaction_type: 'share_reward', status: { $in: ['owed', 'paid', 'pending_hold', 'approved'] } })
        .populate('related_donation_id', 'amount_cents created_at')
        .populate('related_share_id', 'channel')
        .sort({ created_at: -1 })
        .lean(),
    ]);
    if (!shares.length && !rewards.length) throw new Problem(404, 'SHARER_NOT_FOUND', 'They haven’t shared this campaign.');
    const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] || 0), 0);
    return {
      campaign: { id: campaign._id, title: campaign.title },
      sharer: personOf(user),
      share_summary: { total_shares: shares.length, total_clicks: sum(shares, 'clicks'), total_conversions: rewards.length },
      conversions: rewards.map((r) => ({
        reward_id: r._id,
        reward_status: r.status,
        reward_amount_cents: r.amount_cents || 0,
        channel: r.related_share_id?.channel || null,
        earned_at: r.created_at,
        donation: { amount_cents: r.related_donation_id?.amount_cents ?? null, donated_at: r.related_donation_id?.created_at || null },
      })),
      totals: {
        owed_cents: sum(rewards.filter((r) => r.status !== 'paid'), 'amount_cents'),
        paid_cents: sum(rewards.filter((r) => r.status === 'paid'), 'amount_cents'),
      },
    };
  }),

  /** The owner thinks something is wrong. The amount stays set aside until it's sorted out. */
  disputePayout: answer('disputePayout', async (req) => {
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) throw new Problem(400, 'REASON_REQUIRED', 'Say what looks wrong, in a few words.');
    const campaign = await ownCampaign(req);
    const { claim, part } = await changePart(campaign, req.params.withdrawalId, ['pending'], {
      status: 'disputed',
      dispute_reason: reason,
      disputed_at: new Date(),
      disputed_by: req.user._id,
    });
    await CreatorReliabilityService.recordDisputed(req.user._id);
    await tell({
      userId: claim.user_id,
      type: 'payout_disputed',
      data: { campaign_id: campaign._id, campaign_title: campaign.title, reason, withdrawal_id: claim.withdrawal_id, slice_amount_cents: part.amount_cents },
      overrides: {
        title: 'A payment is being questioned',
        message: `The owner of “${campaign.title}” has a question about your ${dollars(part.amount_cents)}: “${reason}”`,
        action_url: '/wallet',
        color: 'warning',
      },
    });
    return { withdrawal_id: claim.withdrawal_id, slice_status: 'disputed', dispute_reason: reason };
  }),

  /** The owner is happy after all, so it goes back to waiting to be paid. */
  withdrawDispute: answer('withdrawDispute', async (req) => {
    const campaign = await ownCampaign(req);
    const { claim, part } = await changePart(campaign, req.params.withdrawalId, ['disputed'], {
      status: 'pending',
      dispute_reason: null,
      disputed_at: null,
      disputed_by: null,
    });
    await tell({
      userId: claim.user_id,
      type: 'payout_requested',
      data: { campaign_id: campaign._id, campaign_title: campaign.title, withdrawal_id: claim.withdrawal_id, slice_amount_cents: part.amount_cents },
      overrides: {
        title: 'Your payment is going ahead',
        message: `The owner of “${campaign.title}” no longer has a question about your ${dollars(part.amount_cents)}.`,
        action_url: '/wallet',
        color: 'success',
      },
    });
    return { withdrawal_id: claim.withdrawal_id, slice_status: 'pending' };
  }),
};

module.exports = CampaignPayoutController;
