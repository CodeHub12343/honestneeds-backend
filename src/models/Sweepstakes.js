const mongoose = require('mongoose');
const { easternMidnight } = require('../config/monthlyDraw');
const Schema = mongoose.Schema;

/**
 * Sweepstakes Model - Represents a monthly random drawing
 * 
 * Monthly Sweepstakes System:
 * - One sweepstakes per month
 * - Automatic random selection from all eligible users (18+, valid state, active account)
 * - Admin selects winner and amount
 * - Winner claims prize via payment method
 * 
 * Status Flow:
 * - 'active': Currently accepting entries (all eligible users auto-included)
 * - 'drawing': Drawing period, winner being selected
 * - 'completed': Winner selected, awaiting claim
 * - 'claimed': Prize claimed by winner
 * - 'cancelled': Drawing cancelled
 */
const sweepstakesSchema = new Schema(
  {
    // Identification
    month: {
      type: String,
      required: true,
      unique: true,
      index: true,
      // Format: "2026-04" (YYYY-MM)
      match: /^\d{4}-\d{2}$/,
    },

    title: {
      type: String,
      required: true,
      // Example: "April 2026 Monthly Drawing"
    },

    description: {
      type: String,
      default: 'Monthly sweepstakes drawing for all eligible users',
    },

    // Prize Details
    prizeAmount: {
      type: Number,
      required: true,
      // Stored in cents (e.g., 50000 = $500.00)
      min: 0,
    },

    prizeDescription: {
      type: String,
      default: 'Cash Prize',
    },

    // Timeline
    entryStartDate: {
      type: Date,
      required: true,
      // When users become eligible (usually first day of month)
    },

    entryEndDate: {
      type: Date,
      required: true,
      // When eligibility period closes (usually last day of month)
    },

    drawingDate: {
      type: Date,
      required: true,
      // When drawing is performed
    },

    claimDeadline: {
      type: Date,
      required: true,
      // Deadline for winner to claim prize
    },

    // Winner Information
    winnerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    // Earlier winners who didn't claim in time or couldn't have the prize
    passedOver: [{ type: Schema.Types.ObjectId, ref: 'User' }],

    // Status & Metadata
    status: {
      type: String,
      enum: ['active', 'drawing', 'completed', 'claimed', 'cancelled'],
      default: 'active',
    },

    // Number of eligible participants (snapshot at drawing time)
    eligibleParticipants: {
      type: Number,
      default: 0,
    },

    // Notes from admin
    adminNotes: {
      type: String,
      default: null,
    },

    // Draw details
    drawMethod: {
      type: String,
      enum: ['random_selection', 'manual_selection'],
      default: 'random_selection',
    },

    drawnByAdmin: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    drawnAt: {
      type: Date,
      default: null,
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
    collection: 'sweepstakes',
  }
);

// Indexes for efficient queries
sweepstakesSchema.index({ status: 1 });
sweepstakesSchema.index({ winnerId: 1 });
sweepstakesSchema.index({ createdAt: -1 });
sweepstakesSchema.index({ entryEndDate: 1 });

// Virtual for formatted prize amount
sweepstakesSchema.virtual('prizeAmountDollars').get(function () {
  return (this.prizeAmount / 100).toFixed(2);
});

// Method to check if drawing is open
sweepstakesSchema.methods.isDrawingOpen = function () {
  const now = new Date();
  return this.status === 'active' && now >= this.entryStartDate && now <= this.entryEndDate;
};

// Method to check if winner can claim
sweepstakesSchema.methods.canWinnerClaim = function () {
  const now = new Date();
  return this.status === 'completed' && this.winnerId && now <= this.claimDeadline;
};

/**
 * The draw to show: this month's if it has one, otherwise the last one while it is being
 * drawn or claimed, otherwise the next one coming. `previous` is the one before, while its
 * prize is unsettled, so a winner can still find it after the next month opens.
 */
sweepstakesSchema.statics.getCurrentSweepstakes = async function () {
  const now = new Date();
  const [open, last, next] = await Promise.all([
    this.findOne({ status: 'active', entryStartDate: { $lte: now }, entryEndDate: { $gte: now } }),
    this.findOne({
      entryEndDate: { $lt: now },
      $or: [{ status: { $in: ['active', 'drawing'] } }, { status: { $in: ['completed', 'claimed'] }, claimDeadline: { $gte: now } }],
    }).sort({ month: -1 }),
    this.findOne({ status: 'active', entryStartDate: { $gt: now } }).sort({ month: 1 }),
  ]);
  return { current: open || last || next, previous: open ? last : null };
};

// Static method to get sweepstakes by month
sweepstakesSchema.statics.getByMonth = async function (month) {
  return this.findOne({ month });
};

/** A month runs from its first to its last moment in New York, wherever the server is. */
sweepstakesSchema.statics.datesFor = function (month) {
  const [year, m] = month.split('-').map(Number);
  const after = easternMidnight(year, m, 1);
  return {
    entryStartDate: easternMidnight(year, m - 1, 1),
    entryEndDate: new Date(after.getTime() - 1000),
    drawingDate: new Date(after.getTime() + 12 * 60 * 60 * 1000),
    claimDeadline: new Date(easternMidnight(year, m, 16).getTime() - 1000),
  };
};

/** Sets up a month, or sets it up again after it was cancelled. */
sweepstakesSchema.statics.createMonthly = async function (month, prizeAmount) {
  const [year, m] = month.split('-').map(Number);
  const name = `${new Date(Date.UTC(year, m - 1, 15)).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })} ${year}`;
  const set = {
    month,
    title: `${name} draw`,
    description: '',
    prizeAmount,
    prizeDescription: `$${(prizeAmount / 100).toFixed(2)} cash prize`,
    ...this.datesFor(month),
    status: 'active',
  };
  return (await this.findOneAndUpdate({ month, status: 'cancelled' }, { $set: set }, { new: true })) || this.create(set);
};

module.exports = mongoose.model('Sweepstakes', sweepstakesSchema);
