/**
 * Payout Service
 * Handles payout processing for campaign creators
 * 
 * Features:
 * - Initiates payouts when campaigns complete
 * - Processes payments via Stripe, PayPal, Bank Transfer
 * - Handles retries and error recovery
 * - Tracks payout status and audit trails
 */

const Payout = require('../models/Payout');
const Campaign = require('../models/Campaign');
const User = require('../models/User');
const winstonLogger = require('../utils/winstonLogger');

class PayoutService {
  // REMOVED (R-1 / F-8): initiatePayout() created a creator "payout" of donation
  // funds with a 20% platform fee on campaign completion. Invalid for the
  // MANUAL-payment model — donors pay creators directly, the platform never holds
  // donation money, so there is nothing to "pay out" and no 20% to take. The
  // platform's only claim is the per-donation fee on the fee-settlement ledger
  // (FeeTransaction / FeeTrackingService.getCreatorFeeStatement). Do not re-add.

  /**
   * Process pending payouts
   * Calls appropriate payment processor based on method
   *
   * @param {string} payoutId - Payout ID
   * @returns {Promise<object>} Processing result
   */
  static async processPayout(payoutId) {
    try {
      // Find payout
      const payout = await Payout.findById(payoutId).populate('creator_id');
      if (!payout) {
        throw new Error('Payout not found');
      }

      // Skip if not pending
      if (!payout.isPending()) {
        winstonLogger.warn('Skipping non-pending payout', {
          payout_id: payout.payout_id,
          status: payout.status,
        });
        return { success: false, reason: 'Payout not pending' };
      }

      // Mark as processing
      payout.markAsProcessing();
      await payout.save();

      // Manual model: automated escrow transfers (Stripe/PayPal/bank) are retired.
      // The platform never holds funds, so payouts are settled manually off-platform
      // (the canonical sharer-payout flow is CampaignPayoutController.markPayoutAsPaid).
      if (payout.payment_method && payout.payment_method !== 'manual') {
        winstonLogger.warn('Non-manual payout method rejected (automated transfers retired)', {
          payout_id: payout.payout_id,
          payment_method: payout.payment_method,
        });
        return {
          success: false,
          error_message: 'Automated transfers are retired. Settle this payout manually.',
          error_code: 'automated_transfers_retired',
        };
      }

      const result = await this._processManualPayout(payout);

      if (result.success) {
        payout.markAsCompleted(result.transaction_id, 'manual');
        await payout.save();

        winstonLogger.info('Manual payout completed', {
          payout_id: payout.payout_id,
          amount_cents: payout.payout_amount_cents,
          transaction_id: result.transaction_id,
        });

        await this._sendPayoutSuccessEmail(payout);
      } else {
        payout.markAsFailed(result.error_message, result.error_code);
        await payout.save();

        winstonLogger.error('Manual payout failed', {
          payout_id: payout.payout_id,
          error_message: result.error_message,
          error_code: result.error_code,
        });
      }

      return result;
    } catch (error) {
      winstonLogger.error('Error processing payout', {
        error: error.message,
        payoutId,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * Process manual payout (off-platform settlement; the only supported method).
   * Automated escrow transfers (Stripe Connect / PayPal / ACH) were retired —
   * the platform never holds funds, so a "manual" payout just records that the
   * money was sent off-platform and stamps a reference.
   * @private
   */
  static async _processManualPayout(payout) {
    try {
      // For manual payouts, we just mark as completed with admin reference
      return {
        success: true,
        transaction_id: 'MANUAL-' + Date.now(),
        processor: 'manual',
      };
    } catch (error) {
      return {
        success: false,
        error_message: error.message,
        error_code: 'manual_payout_error',
      };
    }
  }

  /**
   * Send success email to creator
   * @private
   */
  static async _sendPayoutSuccessEmail(payout) {
    try {
      const emailService = require('./emailService');
      const campaign = await Campaign.findById(payout.campaign_id);
      const creator = await User.findById(payout.creator_id);

      await emailService.sendPayoutSuccess(creator, payout, campaign);
    } catch (error) {
      winstonLogger.error('Failed to send payout success email', {
        error: error.message,
        payoutId: payout.payout_id,
      });
    }
  }

  /**
   * Get payout by ID
   */
  static async getPayoutById(payoutId) {
    return Payout.findById(payoutId)
      .populate('creator_id', 'display_name email')
      .populate('campaign_id', 'campaign_id title');
  }

  /**
   * Get creator's payouts
   */
  static async getCreatorPayouts(creatorId, limit = 50) {
    return Payout.findByCreator(creatorId, limit);
  }

  /**
   * Get campaign's most recent payout
   */
  static async getCampaignPayout(campaignId) {
    return Payout.findByCampaign(campaignId);
  }

  /**
   * Create a payout request for sharer withdrawals (Feature 9)
   * Links sharer's payment method to withdrawal request
   * 
   * @param {Object} data - Payout request data
   * @param {string} data.userId - User requesting payout
   * @param {number} data.amountCents - Amount in cents
   * @param {string} data.paymentMethodId - PaymentMethod document ID
   * @returns {Promise<Object>} Created ShareWithdrawal record with payment details
   */
  /**
   * Split a payout amount across the campaigns whose CLEARED (approved) share
   * rewards the sharer is drawing from, so each campaign's creator can see and
   * pay their own slice (manual model). Allocates oldest-campaign-first against
   * each campaign's available balance (cleared minus amounts already
   * withdrawn/reserved by prior itemized withdrawals).
   * @returns {Promise<{campaign_withdrawals: Array, unallocated_cents: number}>}
   */
  static async allocateAcrossCampaigns(userId, amountCents, session = null) {
    const SharerLedger = require('./SharerLedger');
    const { rows, loose } = await SharerLedger.byCampaign(userId, { session });
    const allocatable = Math.max(0, rows.reduce((n, r) => n + r.available, 0) - loose);
    let remaining = Math.min(amountCents, allocatable);
    const campaign_withdrawals = [];
    for (const row of rows) {
      const take = Math.min(row.available, remaining);
      if (take <= 0) continue;
      campaign_withdrawals.push({ campaign_id: row.campaign_id, amount_cents: take, status: 'pending' });
      remaining -= take;
    }
    return { campaign_withdrawals, unallocated_cents: Math.max(0, amountCents - allocatable), allocatable_cents: allocatable };
  }

  static async createPayoutRequest({ userId, amountCents, paymentMethod }) {
    const mongoose = require('mongoose');
    const crypto = require('crypto');
    const ShareWithdrawal = require('../models/ShareWithdrawal');
    const NotificationDispatcher = require('./NotificationDispatcher');
    const SharerLedger = require('./SharerLedger');

    const payment_details = {
      bank_transfer: { last4: paymentMethod.bank_account_last_four, accountHolder: paymentMethod.bank_account_holder, accountType: paymentMethod.bank_account_type },
      mobile_money: { last4: paymentMethod.mobile_number?.slice(-4), accountType: paymentMethod.mobile_money_provider },
      stripe: { last4: paymentMethod.card_last_four, accountType: paymentMethod.card_brand },
    }[paymentMethod.type];

    const session = await mongoose.startSession();
    let claim;
    try {
      await session.withTransaction(async () => {
        // Touching the person's record makes two requests sent together take turns,
        // so the same money can't be asked for twice.
        await User.updateOne({ _id: userId }, { $set: { updated_at: new Date() } }, { session });
        const { campaign_withdrawals, unallocated_cents, allocatable_cents } = await PayoutService.allocateAcrossCampaigns(userId, amountCents, session);
        if (unallocated_cents > 0) {
          throw Object.assign(new Error(`You have $${(allocatable_cents / 100).toFixed(2)} ready to ask for.`), {
            code: 'INSUFFICIENT_ALLOCATABLE',
            allocatable_cents,
          });
        }
        [claim] = await ShareWithdrawal.create(
          [
            {
              withdrawal_id: `WITHDRAWAL-${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
              user_id: userId,
              amount_requested: amountCents,
              campaign_withdrawals,
              payment_method_id: paymentMethod._id,
              payment_type: paymentMethod.type,
              payment_details,
              status: 'pending',
            },
          ],
          { session }
        );
      });
    } finally {
      await session.endSession();
    }
    // A gift given back at the same moment could leave this asking for too much.
    await Promise.all(claim.campaign_withdrawals.map((s) => SharerLedger.trimClaims(userId, s.campaign_id)));

    try {
      const camps = await Campaign.find({ _id: { $in: claim.campaign_withdrawals.map((s) => s.campaign_id) } }).select('title creator_id').lean();
      await Promise.all(
        claim.campaign_withdrawals.map((slice) => {
          const camp = camps.find((c) => String(c._id) === String(slice.campaign_id));
          if (!camp?.creator_id) return null;
          return NotificationDispatcher.notify({
            userId: camp.creator_id,
            type: 'payout_requested',
            data: { campaign_id: camp._id, campaign_title: camp.title, withdrawal_id: claim.withdrawal_id, slice_amount_cents: slice.amount_cents },
            overrides: {
              title: 'Someone you owe has asked to be paid',
              message: `A person who shared “${camp.title}” has asked for the $${(slice.amount_cents / 100).toFixed(2)} they earned. Pay them directly, then mark it paid.`,
              action_url: `/sharers-payouts/${camp._id}`,
              color: 'info',
            },
          });
        })
      );
    } catch (error) {
      winstonLogger.error('Payout request notice failed', { error: error.message, withdrawal_id: claim.withdrawal_id });
    }
    return claim;
  }
}

module.exports = PayoutService;
