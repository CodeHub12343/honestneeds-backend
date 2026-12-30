const mongoose = require('mongoose');
const dropOldIndex = require('../utils/dropOldIndex');
const Schema = mongoose.Schema;

/**
 * WinnerClaim Model - Tracks prize claims from sweepstakes winners
 * 
 * Claim Flow:
 * 1. Winner receives notification they won
 * 2. Winner initiates claim via /sweepstakes/:id/claim endpoint
 * 3. Claim is created with 'pending' status
 * 4. Admin reviews and approves payment
 * 5. Prize is transferred to winner's account
 * 6. Claim status updated to 'claimed'
 */
const winnerClaimSchema = new Schema(
  {
    // Reference to sweepstakes drawing
    sweepstakesId: {
      type: Schema.Types.ObjectId,
      ref: 'Sweepstakes',
      required: true,
      index: true,
    },

    // Reference to winning user
    winnerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    winnerEmail: {
      type: String,
      required: true,
    },

    // Prize information (snapshot from sweepstakes at time of claim)
    prizeAmount: {
      type: Number,
      required: true,
      // Stored in cents
    },

    // Payment details
    paymentMethod: {
      type: String,
      enum: ['bank_transfer', 'stripe', 'paypal', 'direct_deposit', 'check'],
      default: 'bank_transfer',
    },

    // Account details for payment. The two numbers are encrypted, and removed once the
    // prize is paid or the claim is over; only the last four digits stay.
    paymentDetails: {
      accountName: String,
      accountNumber: String,
      routingNumber: String,
      bankName: String,
      accountLast4: String,
    },

    // What the winner confirmed when claiming
    residenceState: { type: String, default: null },
    confirmedAdult: { type: Boolean, default: false },

    // Turned down for good, so the prize can go to someone else
    final: { type: Boolean, default: false },

    // Claim Status Flow
    status: {
      type: String,
      enum: ['pending', 'approved', 'claimed', 'rejected', 'expired'],
      default: 'pending',
    },

    // Claim Timeline
    claimedAt: {
      type: Date,
      default: null,
      // When user submitted claim
    },

    approvedAt: {
      type: Date,
      default: null,
      // When admin approved payment
    },

    approvedByAdmin: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    paidAt: {
      type: Date,
      default: null,
      // When payment was actually processed
    },

    // Rejection/Notes
    rejectionReason: {
      type: String,
      default: null,
    },

    adminNotes: {
      type: String,
      default: null,
    },

    // Transaction tracking
    transactionId: {
      type: String,
      default: null,
      // Reference to payment processor transaction (unique once it has one, see below)
    },

    // Verification
    verificationAttempts: {
      type: Number,
      default: 0,
    },

    isVerified: {
      type: Boolean,
      default: false,
    },

    // Timestamps
    createdAt: {
      type: Date,
      default: Date.now,
    },

    updatedAt: {
      type: Date,
      default: Date.now,
    },

  },
  {
    timestamps: true,
    collection: 'winner_claims',
  }
);

// Indexes
winnerClaimSchema.index({ sweepstakesId: 1, winnerId: 1 }, { name: 'one_claim_per_winner', unique: true });
winnerClaimSchema.index({ status: 1 });
winnerClaimSchema.index({ createdAt: -1 });
// Only real transaction ids have to differ. Claims start without one, and counting
// those as equal would stop every winner after the first from claiming.
winnerClaimSchema.index(
  { transactionId: 1 },
  { name: 'one_claim_per_transaction', unique: true, partialFilterExpression: { transactionId: { $type: 'string' } } }
);

// Virtual for formatted prize amount
winnerClaimSchema.virtual('prizeAmountDollars').get(function () {
  return (this.prizeAmount / 100).toFixed(2);
});

const WinnerClaim = mongoose.model('WinnerClaim', winnerClaimSchema);

// Remove the earlier versions of the rules above.
dropOldIndex(WinnerClaim, 'transactionId_1');
dropOldIndex(WinnerClaim, 'sweepstakesId_1_winnerId_1');

module.exports = WinnerClaim;
