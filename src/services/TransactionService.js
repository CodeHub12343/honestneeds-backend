/**
 * Transaction Service
 * Handles donation recording, verification, and rejection
 * Includes metrics updates and sweepstakes integration
 */

const EventEmitter = require('events');
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const { PERMISSIONS, resolvePermissions, hasPermission } = require('../config/adminRoles');
const crypto = require('crypto');
const ShareRewardService = require('./ShareRewardService');
const SweepstakesService = require('./SweepstakesService');
const NotificationDispatcher = require('./NotificationDispatcher');
const feeEngine = require('../utils/feeEngine');
const winstonLogger = require('../utils/winstonLogger');

/**
 * Runs `work` inside a database transaction. When two people act on the same
 * campaign at once, one of them is retried with fresh figures instead of failing.
 */
async function inTransaction(work) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => work(session));
  } finally {
    await session.endSession();
  }
}

class TransactionService extends EventEmitter {
  constructor() {
    super();
    // F-9 / R-4: single source of truth for the donation fee rate.
    this.platformFeePercent = feeEngine.DONATION_FEE_RATE;
  }

  /**
   * Record a donation transaction
   * @param {ObjectId} campaignId - Campaign ID
   * @param {ObjectId} supporterId - Supporter/Donor ID
   * @param {Number} amountDollars - Amount in dollars (e.g., 10.50)
   * @param {String} paymentMethod - Payment method (paypal, stripe, etc.)
   * @param {Object} options - Additional options
   * @param {String} options.proofUrl - Optional proof URL
   * @param {String} options.ipAddress - Donor IP address
   * @param {String} options.userAgent - Donor user agent
   * @returns {Promise<Object>} Transaction record or rollback
   */
  async recordDonation(
    campaignId,
    supporterId,
    amountDollars,
    paymentMethod,
    options = {}
  ) {
    const key = options.idempotency_key;
    const alreadySent = async () => {
      const gift = key && (await Transaction.findOne({ idempotency_key: key, supporter_id: supporterId }));
      return gift && { success: true, cached: true, data: this._giftReceipt(gift) };
    };

    try {
      const earlier = await alreadySent();
      if (earlier) return earlier;

      if (!(amountDollars >= 1 && amountDollars <= 10000)) throw new Error(`DONATION_AMOUNT_INVALID: ${amountDollars}`);
      const amountCents = Math.round(amountDollars * 100);
      const { feeCents, netCents } = feeEngine.calculateDonationFee(amountCents);

      let campaign;
      let supporter;
      let transaction;
      // People often give to the same campaign in the same moment, so this
      // retries with fresh figures when two gifts touch it at once.
      await inTransaction(async (session) => {
        campaign = await Campaign.findById(campaignId).session(session);
        if (!campaign) throw new Error('CAMPAIGN_NOT_FOUND: Campaign does not exist');
        if (campaign.status !== 'active') throw new Error(`CAMPAIGN_NOT_ACTIVE: Campaign is ${campaign.status}`);
        // The job that closes ended campaigns runs hourly, so check the date here too.
        if (campaign.end_date && new Date(campaign.end_date).getTime() <= Date.now())
          throw new Error('CAMPAIGN_EXPIRED: Campaign has ended');
        if (campaign.moderation?.review_status === 'rejected')
          throw new Error('CAMPAIGN_NOT_AVAILABLE: Campaign was turned down by staff');

        supporter = await User.findById(supporterId).session(session);
        if (!supporter) throw new Error('SUPPORTER_NOT_FOUND: Supporter does not exist');
        if (String(campaign.creator_id) === String(supporterId))
          throw new Error('SELF_DONATION_NOT_ALLOWED: Cannot donate to your own campaign');
        if (!campaign.payment_methods?.some((method) => method.type === paymentMethod))
          throw new Error(`PAYMENT_METHOD_NOT_ACCEPTED: Campaign does not accept ${paymentMethod}`);

        transaction = new Transaction({
          campaign_id: campaignId,
          supporter_id: supporterId,
          creator_id: campaign.creator_id,
          transaction_type: 'donation',
          amount_cents: amountCents,
          platform_fee_cents: feeCents,
          net_amount_cents: netCents,
          payment_method: paymentMethod,
          // The money moves outside the site, so a gift counts only once the
          // campaign's owner confirms it arrived. Referral rewards wait too.
          status: 'pending',
          proof_url: options.proofUrl,
          payment_sent_at: options.sent ? new Date() : undefined,
          referral_code: options.referralCode || null,
          ip_address: options.ipAddress,
          user_agent: options.userAgent,
          idempotency_key: key || `${supporterId}-${campaignId}-${crypto.randomUUID()}`,
        });
        await transaction.save({ session });
        await Campaign.updateOne(
          { _id: campaignId },
          { $inc: { 'metrics.pending_donations': 1, 'metrics.pending_donation_amount': amountCents } },
          { session }
        );
      });

      try {
        this.emit('donation:pending', {
          transaction_id: transaction.transaction_id,
          campaign_id: campaignId,
          creator_id: campaign.creator_id,
          supporter_id: supporterId,
          amount_dollars: amountDollars,
          platform_fee_dollars: feeCents / 100,
          net_amount_dollars: netCents / 100,
          campaign_name: campaign.title,
          supporter_name: supporter.display_name,
          has_referral: !!transaction.referral_code,
        });
      } catch (eventError) {
        winstonLogger.warn('Telling the owner about a gift failed', { campaignId, error: eventError.message });
      }

      return { success: true, data: this._giftReceipt(transaction), record: transaction };
    } catch (error) {
      // The same gift arrived twice at once and the other copy was saved first.
      if (error.code === 11000) {
        const earlier = await alreadySent();
        if (earlier) return earlier;
      }
      const message = error.message || 'DONATION_RECORD_FAILED';
      if (!/^[A-Z_]+:/.test(message)) winstonLogger.error('Recording a gift failed', { error: message, campaignId });
      return { success: false, error: message.split(':')[0], message };
    }
  }

  _giftReceipt(gift) {
    return {
      transaction_id: gift.transaction_id,
      _id: gift._id,
      status: gift.status,
      payment_sent_at: gift.payment_sent_at || null,
      amount_cents: gift.amount_cents,
      platform_fee_cents: gift.platform_fee_cents,
      net_amount_cents: gift.net_amount_cents,
    };
  }

  /**
   * Map a raw payment method to one of the 4 schema-defined
   * `metrics.donations_by_method` buckets so $inc never writes an
   * off-schema key (which strict-mode updates would silently drop).
   * @param {String} paymentMethod
   * @returns {String} one of paypal|stripe|bank_transfer|other
   * @private
   */
  _methodBucket(paymentMethod) {
    if (['paypal', 'stripe', 'bank_transfer'].includes(paymentMethod)) {
      return paymentMethod;
    }
    return 'other';
  }

  /**
   * Apply or reverse the *verified* campaign accounting for a single donation.
   * This is the one place that mutates verified totals, unique supporters,
   * donations_by_method, the fundraising goal's current_amount, and the
   * denormalized top-level aggregates — keeping them a single, reversible
   * source of truth (fixes F-2 / F-7).
   *
   * @param {ObjectId} campaignId
   * @param {Object} transaction - The donation transaction
   * @param {Number} sign - +1 to apply (on verify), -1 to reverse (on reject)
   * @param {Object} session - Mongo session for atomicity
   * @private
   */
  async _adjustVerifiedDonationAccounting(campaignId, transaction, sign, session, { leavePending = false } = {}) {
    const cents = sign * transaction.amount_cents;
    const donor = transaction.supporter_id;
    const plus = (path, by) => ({ $max: [0, { $add: [{ $ifNull: [`$${path}`, 0] }, by] }] });

    // Someone whose only gift was taken back is no longer a supporter.
    const stillGiving =
      sign > 0 ||
      (await Transaction.exists({
        campaign_id: campaignId,
        supporter_id: donor,
        transaction_type: 'donation',
        status: 'verified',
        _id: { $ne: transaction._id },
      }).session(session));

    // One write for every total, so they can never disagree with each other.
    const bucket = `metrics.donations_by_method.${this._methodBucket(transaction.payment_method)}`;
    await Campaign.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(String(campaignId)) },
      [
        {
          $set: {
            'metrics.total_donations': plus('metrics.total_donations', sign),
            'metrics.total_donation_amount': plus('metrics.total_donation_amount', cents),
            [bucket]: plus(bucket, sign),
            ...(leavePending && {
              'metrics.pending_donations': plus('metrics.pending_donations', -1),
              'metrics.pending_donation_amount': plus('metrics.pending_donation_amount', -transaction.amount_cents),
            }),
            'metrics.unique_supporters': {
              // Older records hold these as text, so compare everyone as text:
              // otherwise a returned gift leaves its donor counted.
              [stillGiving ? '$setUnion' : '$setDifference']: [
                {
                  $map: {
                    input: { $ifNull: ['$metrics.unique_supporters', []] },
                    as: 'who',
                    in: { $toString: '$$who' },
                  },
                },
                [String(donor)],
              ],
            },
            goals: {
              $map: {
                input: { $ifNull: ['$goals', []] },
                as: 'goal',
                in: {
                  $cond: [
                    { $eq: ['$$goal.goal_type', 'fundraising'] },
                    {
                      $mergeObjects: [
                        '$$goal',
                        { current_amount: { $max: [0, { $add: [{ $ifNull: ['$$goal.current_amount', 0] }, cents] }] } },
                      ],
                    },
                    '$$goal',
                  ],
                },
              },
            },
            updated_at: new Date(),
          },
        },
        {
          $set: {
            total_donors: { $size: '$metrics.unique_supporters' },
            average_donation: {
              $cond: [
                { $gt: ['$metrics.total_donations', 0] },
                { $round: [{ $divide: ['$metrics.total_donation_amount', '$metrics.total_donations'] }, 0] },
                0,
              ],
            },
          },
        },
      ],
      { session }
    );
  }

  /**
   * Resolve whether an actor may confirm/reject a campaign's donations.
   * Allowed for the campaign creator ("I received this") or a platform admin.
   * @param {ObjectId} actorId
   * @param {Object} campaign
   * @returns {Promise<{role: 'creator'|'admin'}>}
   * @private
   */
  async _resolveDonationActor(actorId, campaign) {
    if (!actorId) {
      throw new Error('UNAUTHORIZED: Authentication required');
    }
    const actor = await User.findById(actorId);
    if (!actor) {
      throw new Error('UNAUTHORIZED: Actor not found');
    }
    const isAdmin = actor.role === 'admin' && hasPermission(resolvePermissions(actor.admin_roles), PERMISSIONS.FINANCE_ACT);
    const isCreator = campaign.creator_id.toString() === actorId.toString();
    if (!isAdmin && !isCreator) {
      throw new Error('UNAUTHORIZED: Only the campaign creator or an admin can confirm or reject donations');
    }
    // Prefer the 'admin' label when the actor holds admin rights.
    return { role: isAdmin ? 'admin' : 'creator' };
  }

  /**
   * Confirm receipt of a manual donation (creator or admin).
   * Moves the donation from `pending` → `verified`, applies verified accounting
   * atomically, then (post-commit, non-fatal) processes any share-to-Earn
   * conversion, milestone celebrations, real-time broadcast and fee tracking.
   *
   * @param {ObjectId} transactionId - Transaction _id
   * @param {ObjectId} actorId - Creator or admin confirming receipt
   * @returns {Promise<Object>} Verified transaction
   */
  async verifyTransaction(transactionId, actorId) {
    // Who and what, read together before the transaction so its owner isn't kept
    // waiting. Whether the gift is still waiting is checked again inside it.
    let transaction = await this._openGift(transactionId, null);
    const [campaign, supporter] = await Promise.all([
      Campaign.findById(transaction.campaign_id).select('creator_id metrics.total_donations metrics.total_donation_amount').lean(),
      User.exists({ _id: transaction.supporter_id }),
    ]);
    if (!campaign) throw new Error('CAMPAIGN_DELETED: Associated campaign no longer exists');
    const { role: actorRole } = await this._resolveDonationActor(actorId, campaign);

    await inTransaction(async (session) => {
      transaction = await this._openGift(transactionId, session);
      if (transaction.status !== 'pending') throw new Error(`ALREADY_DECIDED: Gift is ${transaction.status}`);
      if (!supporter) throw new Error('SUPPORTER_DELETED: Associated supporter no longer exists');

      const avgDonation =
        campaign.metrics?.total_donations > 0
          ? campaign.metrics.total_donation_amount / campaign.metrics.total_donations / 100
          : 0;
      if (avgDonation > 0 && transaction.amount_dollars > avgDonation * 5) {
        transaction.addNote('warning', 'Donation 5x larger than average', actorId);
      }

      await this._adjustVerifiedDonationAccounting(transaction.campaign_id, transaction, +1, session, { leavePending: true });
      transaction.verify(actorId, actorRole);
      await transaction.save({ session });
    });

    // ===== POST-COMMIT side effects (non-fatal; never roll back a confirmation) =====

    // Share-to-Earn conversion — only now, for confirmed real money.
    if (transaction.referral_code) {
      try {
        const result = await ShareRewardService.processShareConversion({
          campaignId: transaction.campaign_id,
          donationTransactionId: transaction._id,
          referralCode: transaction.referral_code,
          amountCents: transaction.amount_cents,
          supporterId: transaction.supporter_id,
          paymentMethod: transaction.payment_method,
        });
        winstonLogger.info('🔗 verifyTransaction: Share conversion processed', {
          transactionId: transaction.transaction_id,
          reward_created: result?.reward_created || false,
          reason: result?.reason || result?.error,
        });
      } catch (err) {
        winstonLogger.error('⚠️ verifyTransaction: Share conversion failed (non-fatal)', {
          transactionId: transaction.transaction_id,
          error: err.message,
        });
      }
    }

    // Boost results. The owner shouldn't wait for this, and it can't undo a gift.
    require('../models/CampaignBoost')
      .recordBoostEvent(transaction.campaign_id, 'conversion', { revenueCents: transaction.amount_cents })
      .catch((err) => winstonLogger.warn('Counting a gift toward a boost failed', { error: err.message }));

    // CA-19 milestone celebrations — only fire on confirmed totals.
    try {
      const CampaignMilestoneService = require('./CampaignMilestoneService');
      CampaignMilestoneService.checkAndCreateMilestones(transaction.campaign_id).catch((err) => {
        winstonLogger.warn('⚠️ verifyTransaction: Milestone check failed (non-blocking)', {
          campaignId: transaction.campaign_id,
          error: err.message,
        });
      });
    } catch (err) {
      winstonLogger.warn('⚠️ verifyTransaction: Milestone check threw (non-blocking)', {
        error: err.message,
      });
    }

    // Real-time social-proof broadcast — only for confirmed donations.
    try {
      const RealTimeService = require('./RealTimeService');
      RealTimeService.broadcastDonation(transaction.campaign_id, {
        transaction_id: transaction.transaction_id,
        amount_dollars: transaction.amount_dollars,
        amount_cents: transaction.amount_cents,
        donor_name: null,
        message: null,
      });
    } catch (err) {
      winstonLogger.warn('⚠️ verifyTransaction: Real-time broadcast failed (non-blocking)', {
        error: err.message,
      });
    }

    // CF-3: the platform fee is now genuinely OWED by the creator (the donation
    // is confirmed). Record it on the fee-settlement ledger as 'verified' (owed),
    // attributed to the creator. Idempotent, so re-confirmation can't double-bill.
    try {
      const FeeTrackingService = require('./FeeTrackingService');
      // Donations carry no fee today, and a zero fee is nothing to owe.
      if (FeeTrackingService?.recordFee && transaction.platform_fee_cents > 0) {
        await FeeTrackingService.recordFee({
          campaign_id: transaction.campaign_id,
          creator_id: transaction.creator_id,
          transaction_id: transaction._id,
          gross_cents: transaction.amount_cents,
          fee_cents: transaction.platform_fee_cents,
          status: 'verified',
        });
      }
    } catch (err) {
      winstonLogger.warn('⚠️ verifyTransaction: Fee tracking failed (non-blocking)', {
        error: err.message,
      });
    }

    // Verification event for notifications/analytics.
    try {
      this.emit('transaction:verified', {
        transaction_id: transaction.transaction_id,
        campaign_id: transaction.campaign_id,
        supporter_id: transaction.supporter_id,
        verified_by: actorId,
        verified_by_role: actorRole,
        amount_dollars: transaction.amount_dollars,
      });

      // Gamification (XP/streaks/missions/challenges) is bridged off
      // 'donation:recorded'. It must only fire for CONFIRMED donations — never
      // for unverified intents — so we emit it here at verification time, not
      // when the donation was first recorded.
      this.emit('donation:recorded', {
        transaction_id: transaction.transaction_id,
        campaign_id: transaction.campaign_id,
        creator_id: transaction.creator_id,
        supporter_id: transaction.supporter_id,
        amount_dollars: transaction.amount_dollars,
        amount_cents: transaction.amount_cents,
        confirmed_by_role: actorRole,
      });
    } catch (err) {
      winstonLogger.warn('⚠️ verifyTransaction: Event emission failed (non-blocking)', {
        error: err.message,
      });
    }

    this._thankDonor(transaction).catch((err) =>
      winstonLogger.warn('Sending a receipt email failed', { transactionId: transaction.transaction_id, error: err.message })
    );

    return transaction;
  }

  /** The receipt email, sent once the owner has confirmed the money arrived. */
  async _thankDonor(transaction) {
    const [donor, campaign] = await Promise.all([
      User.findById(transaction.supporter_id).select('email display_name first_name last_name').lean(),
      Campaign.findById(transaction.campaign_id).select('title tax_deductible tax_id').lean(),
    ]);
    if (!donor?.email) return;
    const taxDeductible = campaign?.tax_deductible === true;
    await require('../utils/emailService').sendDonationConfirmationEmail(donor.email, {
      campaignTitle: campaign?.title || 'an Honest Need campaign',
      amount: transaction.amount_cents,
      donorName: donor.display_name || [donor.first_name, donor.last_name].filter(Boolean).join(' ') || 'there',
      transactionId: transaction.transaction_id,
      taxDeductible,
      taxId: (taxDeductible && campaign.tax_id) || null,
    });
  }

  /** Reads a gift inside a transaction. */
  async _openGift(transactionId, session) {
    const transaction = await Transaction.findById(transactionId).session(session);
    if (!transaction) throw new Error('TRANSACTION_NOT_FOUND: Transaction does not exist');
    if (transaction.transaction_type !== 'donation') throw new Error('INVALID_TYPE: Not a donation');
    return transaction;
  }

  async _leavePending(transaction, session) {
    await Campaign.findByIdAndUpdate(
      transaction.campaign_id,
      {
        $inc: {
          'metrics.pending_donations': -1,
          'metrics.pending_donation_amount': -transaction.amount_cents,
        },
      },
      { session }
    );
  }

  /** Takes a gift back out of whichever total it was counted in. */
  async _uncount(transaction, session) {
    if (transaction.status === 'pending') return this._leavePending(transaction, session);
    if (transaction.status === 'verified')
      return this._adjustVerifiedDonationAccounting(transaction.campaign_id, transaction, -1, session);
    throw new Error(`ALREADY_DECIDED: Gift is ${transaction.status}`);
  }

  /** After a counted gift is taken back: undo its fee and any sharing reward it earned. */
  async _afterUncount(transaction, wasVerified, why, actorId) {
    if (!wasVerified) return;
    try {
      const FeeTrackingService = require('./FeeTrackingService');
      if (transaction.platform_fee_cents > 0) await FeeTrackingService.reverseFee(transaction._id, why, actorId);
    } catch (err) {
      winstonLogger.warn('Fee reversal failed (non-blocking)', { transactionId: transaction.transaction_id, error: err.message });
    }
    await ShareRewardService.withdrawForDonation(transaction._id);
  }

  async _tell(userId, type, transaction, extra = {}) {
    try {
      const campaign = await Campaign.findById(transaction.campaign_id).select('title').lean();
      await NotificationDispatcher.notify({
        userId,
        type,
        data: {
          campaign_id: transaction.campaign_id,
          campaign_title: campaign?.title,
          amount_cents: transaction.amount_cents,
          ...extra,
        },
      });
    } catch (err) {
      winstonLogger.warn('Could not send a notice about a gift', { type, error: err.message });
    }
  }

  /**
   * The owner (or staff) says a gift never arrived. Works on waiting gifts and
   * on ones confirmed by mistake.
   */
  async rejectTransaction(transactionId, actorId, reason) {
    if (!reason || !reason.trim()) throw new Error('REASON_REQUIRED: Rejection reason is required');
    let transaction;
    let wasVerified = false;
    await inTransaction(async (session) => {
      transaction = await this._openGift(transactionId, session);
      const campaign = await Campaign.findById(transaction.campaign_id).session(session);
      if (!campaign) throw new Error('CAMPAIGN_DELETED: Associated campaign no longer exists');
      await this._resolveDonationActor(actorId, campaign);

      wasVerified = transaction.status === 'verified';
      await this._uncount(transaction, session);
      if (transaction.refund_request?.status === 'requested') {
        transaction.refund_request.status = 'declined';
        transaction.refund_request.decided_by = actorId;
        transaction.refund_request.decided_at = new Date();
        transaction.refund_request.decision_note = 'The money never arrived.';
      }
      transaction.reject(actorId, reason.trim());
      await transaction.save({ session });
    });

    await this._afterUncount(transaction, wasVerified, `Donation rejected: ${reason}`, actorId);
    this.emit('transaction:rejected', {
      transaction_id: transaction.transaction_id,
      campaign_id: transaction.campaign_id,
      supporter_id: transaction.supporter_id,
      reason,
      amount_dollars: transaction.amount_dollars,
    });
    await this._tell(transaction.supporter_id, 'donation_rejected', transaction, { reason: reason.trim() });
    return transaction;
  }

  /** The person who gave asks for their gift back. */
  async requestRefund(transactionId, donorId, reason) {
    if (!reason || !reason.trim()) throw new Error('REASON_REQUIRED: A refund reason is required');
    const transaction = await Transaction.findById(transactionId);
    // Someone else's gift looks exactly like one that doesn't exist.
    if (!transaction || String(transaction.supporter_id) !== String(donorId))
      throw new Error('TRANSACTION_NOT_FOUND: Transaction does not exist');
    if (transaction.transaction_type !== 'donation') throw new Error('INVALID_TYPE: Not a donation');

    const updated = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: ['pending', 'verified'] },
        'refund_request.status': { $nin: ['requested', 'approved'] },
      },
      {
        $set: {
          refund_request: {
            status: 'requested',
            reason: reason.trim(),
            requested_at: new Date(),
            decided_by: null,
            decided_at: null,
            decision_note: null,
          },
        },
        $push: { notes: { action: 'refund_requested', detail: reason.trim(), performed_by: donorId, timestamp: new Date() } },
      },
      { new: true, runValidators: true }
    );
    if (!updated)
      throw new Error(
        transaction.refund_request?.status === 'requested' || ['pending', 'verified'].includes(transaction.status)
          ? 'REFUND_PENDING: Already asked'
          : `NOT_REFUNDABLE: Gift is ${transaction.status}`
      );

    this.emit('donation:refund_requested', {
      transaction_id: updated.transaction_id,
      campaign_id: updated.campaign_id,
      creator_id: updated.creator_id,
      supporter_id: updated.supporter_id,
      amount_dollars: updated.amount_dollars,
      reason: reason.trim(),
    });
    await this._tell(updated.creator_id, 'refund_requested', updated, { reason: reason.trim() });
    return updated;
  }

  /** The owner (or staff) answers a refund request. */
  async decideRefundRequest(transactionId, actorId, decision, note = '') {
    if (!['approve', 'decline'].includes(decision)) throw new Error('INVALID_DECISION: approve or decline');
    if (decision === 'approve') return this._giveBack(transactionId, actorId, { note, asked: true });

    let transaction;
    await inTransaction(async (session) => {
      transaction = await this._openGift(transactionId, session);
      await this._refundActor(transaction, actorId, session);
      if (transaction.refund_request?.status !== 'requested') throw new Error('NO_REFUND_REQUEST: Nothing to answer');
      transaction.refund_request.status = 'declined';
      transaction.refund_request.decided_by = actorId;
      transaction.refund_request.decided_at = new Date();
      transaction.refund_request.decision_note = note || null;
      transaction.addNote('refund_declined', note || 'Refund request declined', actorId);
      await transaction.save({ session });
    });
    this.emit('donation:refund_declined', { transaction_id: transaction.transaction_id, campaign_id: transaction.campaign_id });
    await this._tell(transaction.supporter_id, 'refund_declined', transaction, { reason: note || undefined });
    return transaction;
  }

  /** The owner gives a gift back without being asked. */
  async refundDonation(transactionId, actorId, reason) {
    return this._giveBack(transactionId, actorId, { note: reason, asked: false });
  }

  async _refundActor(transaction, actorId, session) {
    const campaign = await Campaign.findById(transaction.campaign_id).session(session);
    if (!campaign) throw new Error('CAMPAIGN_DELETED: Associated campaign no longer exists');
    return this._resolveDonationActor(actorId, campaign);
  }

  async _giveBack(transactionId, actorId, { note = '', asked }) {
    let transaction;
    let wasVerified = false;
    await inTransaction(async (session) => {
      transaction = await this._openGift(transactionId, session);
      await this._refundActor(transaction, actorId, session);
      const wasAsked = transaction.refund_request?.status === 'requested';
      if (asked && !wasAsked) throw new Error('NO_REFUND_REQUEST: Nothing to answer');

      wasVerified = transaction.status === 'verified';
      await this._uncount(transaction, session);
      transaction.refund(actorId, (wasAsked && transaction.refund_request.reason) || note || 'Given back by the owner');
      if (wasAsked) {
        transaction.refund_request.status = 'approved';
        transaction.refund_request.decided_by = actorId;
        transaction.refund_request.decided_at = new Date();
        transaction.refund_request.decision_note = note || null;
      }
      await transaction.save({ session });
    });

    await this._afterUncount(transaction, wasVerified, 'Donation refunded', actorId);
    this.emit('donation:refunded', { transaction_id: transaction.transaction_id, campaign_id: transaction.campaign_id });
    await this._tell(transaction.supporter_id, 'refund_approved', transaction, { reason: note || undefined });
    return transaction;
  }

  /**
   * CE-7: List refund requests for a campaign (creator or admin).
   * @param {ObjectId} campaignId
   * @param {ObjectId} actorId
   * @param {Object} [opts] - { status='requested', page=1, limit=25 }
   * @returns {Promise<Object>} { requests, pagination }
   */
  async getCampaignRefundRequests(campaignId, actorId, opts = {}) {
    const campaign = await Campaign.findById(campaignId);
    if (!campaign) {
      const e = new Error('CAMPAIGN_NOT_FOUND: Campaign does not exist');
      e.statusCode = 404;
      throw e;
    }
    await this._resolveDonationActor(actorId, campaign);

    const status = opts.status || 'requested';
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(opts.limit, 10) || 25));
    const skip = (page - 1) * limit;

    const query = {
      campaign_id: campaign._id,
      transaction_type: 'donation',
      'refund_request.status': status,
    };

    const [rows, total] = await Promise.all([
      Transaction.find(query)
        .sort({ 'refund_request.requested_at': -1 })
        .skip(skip)
        .limit(limit)
        .populate('supporter_id', 'display_name')
        .lean(),
      Transaction.countDocuments(query),
    ]);

    const requests = rows.map((t) => {
      const d = t.supporter_id;
      const donorName = d
        ? (d.display_name || 'Someone')
        : 'Deleted user';
      return {
        transaction_id: t.transaction_id,
        _id: t._id,
        donor_name: donorName,
        amount_dollars: (t.amount_cents / 100).toFixed(2),
        amount_cents: t.amount_cents,
        donation_status: t.status,
        refund_request: {
          status: t.refund_request?.status,
          reason: t.refund_request?.reason,
          requested_at: t.refund_request?.requested_at,
          decided_at: t.refund_request?.decided_at,
          decision_note: t.refund_request?.decision_note,
        },
        created_at: t.created_at,
      };
    });

    return {
      requests,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  /**
   * Get transaction details
   * @param {ObjectId} transactionId - Transaction ID
   * @returns {Promise<Object>} Transaction details
   */
  async getTransaction(transactionId) {
    const transaction = await Transaction.findById(transactionId)
      .populate('campaign_id', 'campaign_id title status')
      .populate('supporter_id', 'email full_name')
      .populate('creator_id', 'email full_name')
      .exec();

    if (!transaction) {
      throw new Error('TRANSACTION_NOT_FOUND');
    }

    return transaction;
  }

  /**
   * Get user's transactions
   * @param {ObjectId} userId - User ID
   * @param {Number} page - Page number (default 1)
   * @param {Number} limit - Results per page (default 10)
   * @returns {Promise<Object>} Paginated transactions
   */
  async getUserTransactions(userId, page = 1, limit = 10) {
    const skip = (page - 1) * limit;

    const transactions = await Transaction.find({
      supporter_id: userId,
    })
      .sort({ created_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('campaign_id', 'campaign_id title')
      .exec();

    const total = await Transaction.countDocuments({ supporter_id: userId });

    return {
      transactions,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get all transactions (admin)
   * @param {ObjectId} adminId - Admin ID
   * @param {Object} filters - Filter criteria
   * @param {String} filters.status - Transaction status
   * @param {String} filters.campaign_id - Campaign ID
   * @param {Number} filters.page - Page number
   * @param {Number} filters.limit - Results per page
   * @returns {Promise<Object>} Paginated transactions
   */
  async getAllTransactions(adminId, filters = {}) {
    // Check admin permission
    const admin = await User.findById(adminId);
    if (admin?.role !== 'admin') {
      throw new Error('UNAUTHORIZED: Only admins can view all transactions');
    }

    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    // Build filter query
    const query = {};
    if (filters.status) {
      query.status = filters.status;
    }
    if (filters.campaign_id) {
      query.campaign_id = filters.campaign_id;
    }
    if (filters.start_date || filters.end_date) {
      query.created_at = {};
      if (filters.start_date) {
        query.created_at.$gte = new Date(filters.start_date);
      }
      if (filters.end_date) {
        query.created_at.$lte = new Date(filters.end_date);
      }
    }

    const transactions = await Transaction.find(query)
      .sort({ created_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('campaign_id', 'campaign_id title')
      .populate('supporter_id', 'email full_name')
      .populate('creator_id', 'email full_name')
      .exec();

    const total = await Transaction.countDocuments(query);

    return {
      transactions,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
      filters: query,
    };
  }

  /**
   * Get transaction statistics
   * @param {ObjectId} campaignId - Campaign ID
   * @returns {Promise<Object>} Statistics
   */
  async getTransactionStats(campaignId) {
    const stats = await Transaction.aggregate([
      {
        $match: { campaign_id: campaignId },
      },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          total_amount_cents: { $sum: '$amount_cents' },
          total_fees_cents: { $sum: '$platform_fee_cents' },
          total_net_cents: { $sum: '$net_amount_cents' },
        },
      },
    ]);

    // Format response
    const formatted = {
      total_transactions: 0,
      total_amount_dollars: 0,
      total_fees_dollars: 0,
      total_net_dollars: 0,
      by_status: {},
    };

    stats.forEach(stat => {
      formatted.total_transactions += stat.count;
      formatted.total_amount_dollars += stat.total_amount_cents / 100;
      formatted.total_fees_dollars += stat.total_fees_cents / 100;
      formatted.total_net_dollars += stat.total_net_cents / 100;
      formatted.by_status[stat._id] = {
        count: stat.count,
        amount_dollars: (stat.total_amount_cents / 100).toFixed(2),
      };
    });

    return formatted;
  }

  /**
   * Set external service references
   */
  setSweepstakesService(service) {
    this.sweepstakesService = service;
    return this;
  }

  setNotificationService(service) {
    this.notificationService = service;
    return this;
  }

  /**
   * Get event emitter
   */
  getEventEmitter() {
    return this;
  }
}

// Export singleton
module.exports = new TransactionService();
