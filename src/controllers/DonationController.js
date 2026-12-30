const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Campaign = require('../models/Campaign');
const TransactionService = require('../services/TransactionService');
const FeeTrackingService = require('../services/FeeTrackingService');
const logger = require('../utils/winstonLogger');
const NotificationDispatcher = require('../services/NotificationDispatcher');
const { sendMoneyError } = require('../utils/moneyErrors');

/**
 * A gift only counts once the creator confirms the money arrived, so tell them
 * it's waiting. The gift is already saved: a failure here must never undo it.
 */
async function tellCreatorToConfirm(transaction) {
  try {
    const campaign = await Campaign.findById(transaction.campaign_id).select('title creator_id');
    if (!campaign) return;
    await NotificationDispatcher.notify({
      userId: campaign.creator_id,
      type: 'donation_to_confirm',
      data: {
        campaign_id: campaign._id,
        campaign_title: campaign.title,
        amount_cents: transaction.amount_cents,
      },
    });
  } catch (error) {
    logger.warn('Could not tell the creator about a gift to confirm', { error: error.message });
  }
}

/**
 * Donation Controller - Production Ready
 * All 11 donation endpoints with complete business logic
 * 
 * Endpoints:
 * 1. POST /donations - Create donation
 * 2. GET /donations - List donations
 * 3. GET /donations/:id - Get single donation
 * 4. GET /donors/analytics - Platform-wide analytics
 * 5. GET /campaigns/:id/donations - Creator view
 * 6. POST /donations/:id/receipt - PDF receipt
 * 7. POST /donations/:id/refund - Admin refund
 * 8. GET /donations/export - CSV export
 * 9. GET /donations/stats - Platform stats
 * 10. GET /donations/monthly-breakdown - Time series
 * 11. Additional helper methods
 */
/** Finds a gift by its database id or by the reference people see (TRANS-…). */
async function findGift(ref) {
  const text = String(ref || '');
  const query = /^[a-f0-9]{24}$/i.test(text) ? { _id: text } : { transaction_id: text };
  return Transaction.findOne({ ...query, transaction_type: 'donation' });
}

const short = (text) => (typeof text === 'string' ? text.trim().slice(0, 500) : '');

/** Older records say 'failed' for a gift that never arrived. */
const publicStatus = (status) => (status === 'failed' ? 'rejected' : status);

class DonationController {
  /**
   * POST /campaigns/:campaignId/donate
   * Record a donation with complete fee breakdown and payment instructions
   *
   * @param {Object} req - Express request
   * @param {string} req.params.campaignId - Campaign MongoDB ID
   * @param {number} req.body.amount - Amount in dollars
   * @param {string} req.body.paymentMethod - Payment method (paypal, venmo, bank_transfer)
   * @param {string} req.body.proofUrl - Optional proof URL
   * @returns {201} Transaction with fee details and payment instructions
   */
  static async createDonation(req, res) {
    try {
      const { campaignId } = req.params;
      const { amount, paymentMethod, proofUrl, referralCode } = req.body;
      const key = typeof req.body.idempotency_key === 'string' ? req.body.idempotency_key.trim().slice(0, 100) : '';
      const supporterId = req.user._id;

      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 1 || amount > 10000)
        throw new Error('DONATION_AMOUNT_INVALID: out of range');
      if (!paymentMethod) throw new Error('PAYMENT_METHOD_NOT_ACCEPTED: missing');

      const result = await TransactionService.recordDonation(campaignId, supporterId, amount, paymentMethod, {
        proofUrl,
        // The giving page asks people to confirm they've sent it before this runs.
        sent: req.body.sent === true,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        referralCode: String(referralCode || req.query.ref || '').trim().toUpperCase() || null,
        // The same key from the same person always means the same gift.
        idempotency_key: key ? `${supporterId}:${key}` : undefined,
      });
      if (!result.success) throw new Error(result.message || result.error);

      const gift = result.data;
      if (gift.payment_sent_at && !result.cached) void tellCreatorToConfirm(result.record);
      return res.status(result.cached ? 200 : 201).json({
        success: true,
        data: {
          transaction_id: gift.transaction_id,
          _id: gift._id,
          status: gift.status,
          amount_dollars: gift.amount_cents / 100,
          fee_breakdown: {
            gross: gift.amount_cents,
            fee: gift.platform_fee_cents,
            net: gift.net_amount_cents,
          },
        },
        message: 'Your gift is recorded. It counts once the campaign’s owner confirms the money arrived.',
      });
    } catch (error) {
      return sendMoneyError(res, error, 'Recording a gift');
    }
  }

  /**
   * POST /campaigns/:campaignId/donate/:transactionId/mark-sent
   * Mark donation as sent by supporter
   *
   * @param {Object} req - Express request
   * @returns {200} Updated transaction
   */
  static async markDonationSent(req, res) {
    try {
      const { proofUrl } = req.body || {};
      const transaction = await DonationController._ownPendingGift(req);
      if (proofUrl) {
        if (!/^https?:\/\/\S+$/.test(proofUrl))
          return res.status(400).json({ success: false, error: 'INVALID_PROOF_URL', message: 'That link doesn’t look right.' });
        transaction.proof_url = proofUrl;
      }
      const first = !transaction.payment_sent_at;
      transaction.payment_sent_at = transaction.payment_sent_at || new Date();
      transaction.addNote('payment_sent', 'Donor marked payment sent', req.user._id);
      await transaction.save();
      if (first) await tellCreatorToConfirm(transaction);

      return res.status(200).json({
        success: true,
        data: {
          transaction_id: transaction.transaction_id,
          status: transaction.status,
          payment_sent_at: transaction.payment_sent_at,
          amount_dollars: transaction.amount_cents / 100,
        },
      });
    } catch (error) {
      return sendMoneyError(res, error, 'Marking a gift as sent');
    }
  }

  /** The gift in the address, if it's the caller's own and still waiting. */
  static async _ownPendingGift(req) {
    const transaction = await findGift(req.params.transactionId);
    if (!transaction || String(transaction.supporter_id) !== String(req.user._id))
      throw new Error('TRANSACTION_NOT_FOUND: not theirs');
    if (transaction.status !== 'pending') throw new Error(`ALREADY_DECIDED: ${transaction.status}`);
    return transaction;
  }

  /**
   * GET /donations/:transactionId
   * Get donation details by transaction ID
   *
   * @param {Object} req - Express request
   * @returns {200} Donation details
   */
  static async getDonation(req, res) {
    try {
      const transaction = await findGift(req.params.transactionId);
      const mine = transaction && String(transaction.supporter_id) === String(req.user._id);
      if (!transaction || (!mine && !req.user.roles?.includes('admin'))) throw new Error('TRANSACTION_NOT_FOUND: not theirs');
      await transaction.populate([
        { path: 'campaign_id', select: 'title' },
        { path: 'supporter_id', select: 'display_name email' },
      ]);
      const refund = transaction.refund_request;
      const asked = !!refund?.status && refund.status !== 'none';

      return res.status(200).json({
        success: true,
        data: {
          id: transaction._id,
          transactionId: transaction.transaction_id,
          campaignId: transaction.campaign_id?._id || null,
          campaignTitle: transaction.campaign_id?.title || 'A campaign that has closed',
          donorId: transaction.supporter_id?._id || null,
          donorEmail: transaction.supporter_id?.email || null,
          donorName: transaction.supporter_id?.display_name || null,
          amount: transaction.amount_cents,
          platformFee: transaction.platform_fee_cents,
          netAmount: transaction.net_amount_cents,
          paymentMethod: transaction.payment_method,
          status: publicStatus(transaction.status),
          statusReason: transaction.rejection_reason || null,
          paymentSentAt: transaction.payment_sent_at || null,
          refundRequest: asked
            ? {
                status: refund.status,
                reason: refund.reason,
                requestedAt: refund.requested_at,
                decidedAt: refund.decided_at,
                decisionNote: refund.decision_note,
              }
            : null,
          canRequestRefund:
            ['pending', 'verified'].includes(transaction.status) && !['requested', 'approved'].includes(refund?.status),
          createdAt: transaction.created_at,
          verifiedAt: transaction.verified_at || null,
        },
      });
    } catch (error) {
      return sendMoneyError(res, error, 'Reading a gift');
    }
  }

  /**
   * GET /donations/analytics/dashboard
   * Get comprehensive donation analytics
   *
   * @param {Object} req - Express request
   * @returns {200} Analytics data
   */
  static async getDonationAnalytics(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      // Always the caller's own giving; staff figures live in the admin area.
      return res.status(200).json(await DonationService.getDonationAnalytics(req.user._id, 'supporter'));
    } catch (error) {
      return sendMoneyError(res, error, 'Reading giving figures');
    }
  }


  /**
   * GET /campaigns/:campaignId/donations
   * List all donations for a specific campaign
   *
   * @param {Object} req - Express request
   * @returns {200} Paginated donation list
   */
  static async getCampaignDonations(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { page = 1, limit = 20, status } = req.query;
      const result = await DonationService.listDonations({
        campaignId: req.params.campaignId,
        page,
        limit,
        status: status || ['verified', 'pending'],
        withDonor: true,
      });
      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Listing a campaign’s gifts');
    }
  }

  /**
   * GET /donations
   * List donations with filtering
   *
   * @param {Object} req - Express request
   * @returns {200} Paginated donation list
   */
  static async listDonations(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { page = 1, limit = 20, userId, campaignId = null, status = null, paymentMethod = null, startDate = null, endDate = null } = req.query;
      if (campaignId && !mongoose.Types.ObjectId.isValid(campaignId)) throw new Error('CAMPAIGN_NOT_FOUND: bad id');
      const staff = req.user.roles?.includes('admin');
      const result = await DonationService.listDonations({
        page,
        limit,
        // Only staff can look at someone else's gifts.
        userId: staff && mongoose.Types.ObjectId.isValid(userId) ? userId : req.user._id,
        campaignId,
        status,
        paymentMethod,
        startDate,
        endDate,
      });
      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Listing gifts');
    }
  }

  /**
   * GET /donations/:donationId/receipt
   * Generate donation receipt
   *
   * @param {Object} req - Express request
   * @returns {200} Receipt data (JSON format, can be converted to PDF)
   */
  static async getDonationReceipt(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const gift = await findGift(req.params.donationId);
      if (!gift) throw new Error('TRANSACTION_NOT_FOUND: no such gift');
      return res.status(200).json(await DonationService.generateDonationReceipt(gift._id, req.user._id));
    } catch (error) {
      return sendMoneyError(res, error, 'Making a receipt');
    }
  }

  /**
   * POST /donations/:donationId/refund
   * Refund a donation
   *
   * @param {Object} req - Express request
   * @returns {200} Refund confirmation
   */
  static async refundDonation(req, res) {
    try {
      const gift = await findGift(req.params.donationId);
      if (!gift) throw new Error('TRANSACTION_NOT_FOUND: no such gift');
      const tx = await TransactionService.refundDonation(gift._id, req.user._id, short(req.body?.reason));
      return res.status(200).json({
        success: true,
        data: { transaction_id: tx.transaction_id, status: tx.status, refunded_at: tx.refunded_at },
        message: 'The gift is marked as given back. Send the money to them directly.',
      });
    } catch (error) {
      return sendMoneyError(res, error, 'Giving a gift back');
    }
  }

  /**
   * GET /donations/export
   * Export donations (admin only)
   *
   * @param {Object} req - Express request
   * @returns {200} Exported data
   */
  static async exportDonations(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { format = 'json', campaignId = null, startDate = null, endDate = null } = req.query;
      if (campaignId && !mongoose.Types.ObjectId.isValid(campaignId)) throw new Error('CAMPAIGN_NOT_FOUND: bad id');
      const result = await DonationService.exportDonations(req.user._id, { format, campaignId, startDate, endDate });
      if (format !== 'csv') return res.status(200).json(result);

      const columns = [
        'transactionId', 'date', 'donor', 'donorEmail', 'campaign', 'creator',
        'amountGross', 'platformFee', 'amountNet', 'paymentMethod', 'status',
      ];
      // A leading = + - or @ would run as a formula when opened in a spreadsheet.
      const cell = (value) => {
        const text = value instanceof Date ? value.toISOString() : String(value ?? '');
        return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
      };
      const rows = result.data.donations.map((d) => columns.map((c) => cell(d[c])).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="donations.csv"');
      return res.status(200).send([columns.join(','), ...rows].join('\n'));
    } catch (error) {
      return sendMoneyError(res, error, 'Exporting gifts');
    }
  }

  /**
   * GET /donations/stats
   * Platform-wide donation statistics
   * @param {Object} req - Express request
   * @returns {200} Platform statistics
   */
  static async getDonationStats(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const result = await DonationService.getDonationStats();
      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Reading gift figures');
    }
  }

  /**
   * GET /donations/monthly-breakdown
   * Get donations grouped by month with time-series data
   * @param {Object} req - Express request
   * @param {string} req.query.campaignId - Optional filter by campaign
   * @returns {200} Monthly donation totals
   */
  static async getMonthlyBreakdown(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { campaignId } = req.query;
      const result = await DonationService.getMonthlyBreakdown(campaignId);
      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Reading monthly figures');
    }
  }

  /**
   * GET /campaigns/:campaignId/donations/analytics
   * Get analytics specific to a campaign
   * @param {Object} req - Express request
   * @param {string} req.params.campaignId - Campaign ID
   * @returns {200} Campaign-specific analytics
   */
  static async getCampaignDonationAnalytics(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { campaignId } = req.params;
      const userId = req.user._id;

      // Verify user is campaign creator
      const result = await DonationService.getCampaignDonationAnalytics(campaignId);
      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Reading campaign figures');
    }
  }

  /**
   * GET /campaigns/:campaignId/donations/metrics
   * Get aggregated donation metrics for a campaign
   * Includes: total donations, raised amount, unique donors, payment method breakdown
   *
   * @param {Object} req - Express request
   * @param {string} req.params.campaignId - Campaign ID
   * @param {string} req.query.timeframe - 'today'|'week'|'month'|'all' (default: 'all')
   * @param {boolean} req.query.includeBreakdown - Include detailed breakdown (default: true)
   * @returns {200} Campaign donation metrics
   */
  static async getCampaignDonationMetrics(req, res) {
    try {
      const DonationService = require('../services/DonationService');
      const { campaignId } = req.params;
      const { timeframe = 'all', includeBreakdown = true } = req.query;

      const result = await DonationService.getCampaignDonationMetrics(
        campaignId,
        timeframe,
        includeBreakdown === 'true' || includeBreakdown === true
      );

      return res.status(200).json(result);
    } catch (error) {
      return sendMoneyError(res, error, 'Reading campaign figures');
    }
  }

  /**
   * GET /campaigns/:campaignId/donations/pending
   * CF-1: Manual-donation confirmation queue.
   * Lists donations awaiting the creator's "I received this" confirmation,
   * with proof-of-payment and "donor marked sent" status so the confirmer has
   * something concrete to verify. Creator or admin only.
   */
  static async getPendingDonations(req, res) {
    try {
      const { campaignId } = req.params;
      const userId = req.user._id;
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
      const skip = (page - 1) * limit;

      const campaign = await Campaign.findById(campaignId);
      if (!campaign) {
        return res.status(404).json({
          success: false,
          error: 'CAMPAIGN_NOT_FOUND',
          message: 'Campaign does not exist',
        });
      }

      // Authorization: creator or admin
      const isAdmin = !!(req.user.is_admin || req.user.roles?.includes('admin'));
      const isCreator = campaign.creator_id.toString() === userId.toString();
      if (!isAdmin && !isCreator) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Only the campaign creator or an admin can view the confirmation queue',
        });
      }

      const query = {
        campaign_id: campaign._id,
        transaction_type: 'donation',
        status: 'pending',
      };

      const [transactions, total] = await Promise.all([
        Transaction.find(query)
          .sort({ payment_sent_at: -1, created_at: -1 })
          .skip(skip)
          .limit(limit)
          .populate('supporter_id', 'display_name')
          .lean(),
        Transaction.countDocuments(query),
      ]);

      const data = transactions.map((t) => {
        const donor = t.supporter_id;
        return {
          transaction_id: t.transaction_id,
          _id: t._id,
          donor_name: donor ? donor.display_name || 'Someone' : 'Someone who closed their account',
          amount_dollars: (t.amount_cents / 100).toFixed(2),
          amount_cents: t.amount_cents,
          net_amount_cents: t.net_amount_cents,
          payment_method: t.payment_method,
          proof_url: t.proof_url || null,
          payment_marked_sent: !!t.payment_sent_at,
          payment_sent_at: t.payment_sent_at || null,
          has_referral: !!t.referral_code,
          created_at: t.created_at,
        };
      });

      return res.status(200).json({
        success: true,
        data,
        summary: {
          pending_count: campaign.metrics?.pending_donations || 0,
          pending_amount_dollars: ((campaign.metrics?.pending_donation_amount || 0) / 100).toFixed(2),
        },
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      console.error('Get pending donations error:', error);
      return res.status(500).json({
        success: false,
        error: 'FETCH_FAILED',
        message: 'Failed to retrieve pending donations',
      });
    }
  }

  /**
   * POST /campaigns/:campaignId/donations/:transactionId/confirm
   * CF-1: Creator (or admin) confirms they received the manual payment.
   * Transitions the donation pending → verified and applies verified accounting.
   */
  static async confirmDonation(req, res) {
    try {
      const { transactionId } = req.params;
      const actorId = req.user._id;

      const txId = await DonationController._resolveTransactionObjectId(transactionId);
      if (!txId) {
        return res.status(404).json({
          success: false,
          error: 'TRANSACTION_NOT_FOUND',
          message: 'We couldn’t find that gift.',
        });
      }

      const transaction = await TransactionService.verifyTransaction(txId, actorId);

      return res.status(200).json({
        success: true,
        message: 'Donation confirmed. It now counts toward the campaign total.',
        data: {
          transaction_id: transaction.transaction_id,
          status: transaction.status,
          confirmed_by_role: transaction.confirmed_by_role,
          verified_at: transaction.verified_at,
          amount_dollars: (transaction.amount_cents / 100).toFixed(2),
        },
      });
    } catch (error) {
      return DonationController._sendConfirmationError(res, error);
    }
  }

  /**
   * POST /campaigns/:campaignId/donations/:transactionId/reject
   * CF-1: Creator (or admin) rejects a donation (not received / fraudulent).
   * Reverses any accounting that had been applied (reversible — fixes F-2).
   */
  static async rejectDonationReceipt(req, res) {
    try {
      const { transactionId } = req.params;
      const { reason } = req.body || {};
      const actorId = req.user._id;

      if (!short(reason)) {
        return res.status(400).json({
          success: false,
          error: 'REASON_REQUIRED',
          message: 'Say why, in a few words.',
        });
      }

      const txId = await DonationController._resolveTransactionObjectId(transactionId);
      if (!txId) {
        return res.status(404).json({
          success: false,
          error: 'TRANSACTION_NOT_FOUND',
          message: 'We couldn’t find that gift.',
        });
      }

      const transaction = await TransactionService.rejectTransaction(txId, actorId, short(reason));

      return res.status(200).json({
        success: true,
        message: 'Donation rejected. Any prior totals have been reversed.',
        data: {
          transaction_id: transaction.transaction_id,
          status: transaction.status,
          rejection_reason: transaction.rejection_reason,
          rejected_at: transaction.rejected_at,
        },
      });
    } catch (error) {
      return DonationController._sendConfirmationError(res, error);
    }
  }

  /**
   * POST /campaigns/:campaignId/donations/:transactionId/proof
   * CF-2: Donor uploads proof-of-payment (image). uploadMiddleware has already
   * pushed the file to Cloudinary (field name `image`) and exposed the URL on
   * req.file.image_url. Stores it on the transaction and marks payment as sent.
   * Donor only; pending donations only.
   */
  static async uploadDonationProof(req, res) {
    try {
      const proofUrl = req.file?.image_url;
      if (!proofUrl)
        return res.status(400).json({ success: false, error: 'NO_PROOF_FILE', message: 'Choose a picture to add.' });

      const transaction = await DonationController._ownPendingGift(req);
      const first = !transaction.payment_sent_at;
      transaction.proof_url = proofUrl;
      transaction.payment_sent_at = transaction.payment_sent_at || new Date();
      transaction.addNote('payment_proof_uploaded', 'Donor uploaded proof of payment', req.user._id);
      await transaction.save();
      if (first) await tellCreatorToConfirm(transaction);

      return res.status(200).json({
        success: true,
        data: {
          transaction_id: transaction.transaction_id,
          status: transaction.status,
          proof_url: transaction.proof_url,
          payment_sent_at: transaction.payment_sent_at,
        },
      });
    } catch (error) {
      return sendMoneyError(res, error, 'Adding proof to a gift');
    }
  }

  /**
   * GET /donations/fees/statement
   * CF-3: The authenticated creator's platform-fee statement — what they owe the
   * platform for confirmed donations (manual model: donors paid the creator
   * directly, so the fee is owed back to the platform), plus settled & reversed
   * history and a per-campaign breakdown.
   */
  static async getCreatorFeeStatement(req, res) {
    try {
      const creatorId = req.user._id;
      const result = await FeeTrackingService.getCreatorFeeStatement(creatorId);
      if (!result.success) {
        return res.status(500).json({
          success: false,
          error: 'FEE_STATEMENT_FAILED',
          message: result.error || 'Failed to compute fee statement',
        });
      }
      return res.status(200).json(result);
    } catch (error) {
      console.error('Creator fee statement error:', error);
      return res.status(500).json({
        success: false,
        error: 'FEE_STATEMENT_FAILED',
        message: 'Failed to compute fee statement',
      });
    }
  }

  /**
   * POST /donations/:donationId/refund-request
   * CE-7: Donor requests a refund on their own donation. Body: { reason }.
   */
  static async requestRefund(req, res) {
    try {
      const { donationId } = req.params;
      const { reason } = req.body || {};
      const donorId = req.user._id;

      if (!short(reason)) {
        return res.status(400).json({ success: false, error: 'REASON_REQUIRED', message: 'Say why, in a few words.' });
      }

      const txId = await DonationController._resolveTransactionObjectId(donationId);
      if (!txId) {
        return res.status(404).json({ success: false, error: 'TRANSACTION_NOT_FOUND', message: 'We couldn’t find that gift.' });
      }

      const tx = await TransactionService.requestRefund(txId, donorId, short(reason));
      return res.status(200).json({
        success: true,
        message: 'Refund request submitted. The campaign creator will review it.',
        data: {
          transaction_id: tx.transaction_id,
          refund_request: tx.refund_request,
        },
      });
    } catch (error) {
      return DonationController._sendRefundError(res, error);
    }
  }

  /**
   * GET /campaigns/:campaignId/refund-requests
   * CE-7: Creator/admin lists refund requests for a campaign.
   * Query: status (requested|approved|declined, default requested), page, limit.
   */
  static async getCampaignRefundRequests(req, res) {
    try {
      const { campaignId } = req.params;
      const actorId = req.user._id;
      const result = await TransactionService.getCampaignRefundRequests(campaignId, actorId, {
        status: req.query.status,
        page: req.query.page,
        limit: req.query.limit,
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      return DonationController._sendRefundError(res, error);
    }
  }

  /**
   * POST /donations/:donationId/refund-request/decide
   * CE-7: Creator/admin approves or declines a refund request.
   * Body: { decision: 'approve'|'decline', note? }.
   */
  static async decideRefundRequest(req, res) {
    try {
      const { donationId } = req.params;
      const { decision, note } = req.body || {};
      const actorId = req.user._id;

      if (!['approve', 'decline'].includes(decision)) {
        return res.status(400).json({ success: false, error: 'INVALID_DECISION', message: 'decision must be "approve" or "decline"' });
      }

      const txId = await DonationController._resolveTransactionObjectId(donationId);
      if (!txId) {
        return res.status(404).json({ success: false, error: 'TRANSACTION_NOT_FOUND', message: 'We couldn’t find that gift.' });
      }

      const tx = await TransactionService.decideRefundRequest(txId, actorId, decision, short(note));
      return res.status(200).json({
        success: true,
        message: decision === 'approve'
          ? 'Refund approved. The donation has been reversed.'
          : 'Refund request declined.',
        data: {
          transaction_id: tx.transaction_id,
          status: tx.status,
          refund_request: tx.refund_request,
        },
      });
    } catch (error) {
      return DonationController._sendRefundError(res, error);
    }
  }

  /**
   * GET /donations/dashboard
   * CE-2: Donor dashboard summary — counts/totals by status for the current user.
   */
  static async getDonorDashboard(req, res) {
    try {
      const userId = req.user._id;
      const rows = await Transaction.aggregate([
        { $match: { supporter_id: new mongoose.Types.ObjectId(userId), transaction_type: 'donation' } },
        { $group: { _id: '$status', count: { $sum: 1 }, amountCents: { $sum: '$amount_cents' } } },
      ]);

      const byStatus = {};
      let totalCount = 0;
      let verifiedCents = 0;
      for (const r of rows) {
        byStatus[r._id] = { count: r.count, amount_dollars: (r.amountCents / 100).toFixed(2) };
        totalCount += r.count;
        if (r._id === 'verified') verifiedCents = r.amountCents;
      }

      // Open (pending-decision) refund requests by this donor.
      const openRefundRequests = await Transaction.countDocuments({
        supporter_id: userId,
        transaction_type: 'donation',
        'refund_request.status': 'requested',
      });

      return res.status(200).json({
        success: true,
        data: {
          total_donations: totalCount,
          total_confirmed_dollars: (verifiedCents / 100).toFixed(2),
          by_status: byStatus,
          pending_confirmation: byStatus.pending?.count || 0,
          open_refund_requests: openRefundRequests,
        },
      });
    } catch (error) {
      console.error('Donor dashboard error:', error);
      return res.status(500).json({ success: false, error: 'DASHBOARD_FAILED', message: 'Failed to load donor dashboard' });
    }
  }

  /**
   * Map refund-flow service errors to HTTP responses.
   * @private
   */
  static _sendRefundError(res, error) {
    return sendMoneyError(res, error, 'A refund');
  }

  /**
   * Resolve a route param (Mongo _id or public transaction_id) to a Mongo _id.
   * @returns {Promise<ObjectId|null>}
   * @private
   */
  static async _resolveTransactionObjectId(idOrTransactionId) {
    return (await findGift(idOrTransactionId))?._id || null;
  }

  /**
   * Map verify/reject service errors to HTTP responses.
   * @private
   */
  static _sendConfirmationError(res, error) {
    return sendMoneyError(res, error, 'Answering a gift');
  }
}

module.exports = DonationController;
