const crypto = require('crypto');
const mongoose = require('mongoose');
const Sweepstakes = require('../models/Sweepstakes');
const WinnerClaim = require('../models/WinnerClaim');
const User = require('../models/User');
const AuditLogger = require('../services/AuditLogger');
const NotificationDispatcher = require('../services/NotificationDispatcher');
const { encryptField, maybeDecrypt } = require('../utils/fieldEncryption');
const { EXCLUDED_PATTERN, EXCLUDED_STATES, CLAIM_DAYS, isExcludedState, isRoutingNumber } = require('../config/monthlyDraw');

/**
 * The monthly draw.
 *
 * Members are entered automatically. Once entries close, staff ask for a winner and one
 * is picked at random. The winner confirms their age and state, gives a bank account, and
 * staff check the claim, send the money and mark it paid.
 */

class DrawError extends Error {
  constructor(message, statusCode = 400, code = 'DRAW_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Sends what a handler returns, and hands anything thrown to the shared error handler. */
const reply = (work, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await work(req) });
  } catch (error) {
    next(error);
  }
};

const same = (a, b) => String(a) === String(b);
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function findDraw(id) {
  const draw = mongoose.isValidObjectId(id) ? await Sweepstakes.findById(id) : null;
  if (!draw) throw new DrawError('We couldn’t find that draw', 404, 'DRAW_NOT_FOUND');
  return draw;
}

const view = (s) => ({
  id: s._id,
  month: s.month,
  title: s.title,
  description: s.description,
  prizeAmount: s.prizeAmount,
  prizeAmountDollars: s.prizeAmountDollars,
  prizeDescription: s.prizeDescription,
  entryStartDate: s.entryStartDate,
  entryEndDate: s.entryEndDate,
  drawingDate: s.drawingDate,
  claimDeadline: s.claimDeadline,
  status: s.status,
  isDrawingOpen: s.isDrawingOpen(),
});

/** Bank numbers are only kept until the prize is paid or the claim is over. */
const FORGET_ACCOUNT = { 'paymentDetails.accountNumber': 1, 'paymentDetails.routingNumber': 1 };

/** Whether the prize can go to someone else: the winner ran out of time, or can't have it. */
async function canDrawAgain(draw) {
  if (draw.status !== 'completed' || !draw.winnerId) return false;
  const claim = await WinnerClaim.findOne({ sweepstakesId: draw._id, winnerId: draw.winnerId }).lean();
  if (claim?.final) return true;
  if (claim && claim.status !== 'rejected') return false;
  return new Date() > draw.claimDeadline;
}

/** Members who could win. Age and state are confirmed again when the winner claims. */
const entrants = (draw) => ({
  _id: { $nin: draw.passedOver || [] },
  role: { $ne: 'admin' },
  blocked: { $ne: true },
  deleted_at: null,
  created_at: { $lte: draw.entryEndDate },
  'location.state': { $not: EXCLUDED_PATTERN },
});

const notice = (type, draw, extra = {}) =>
  NotificationDispatcher.notify({
    userId: draw.winnerId,
    type,
    data: { draw_id: draw._id, draw_title: draw.title, amount_cents: draw.prizeAmount, claim_by: draw.claimDeadline, ...extra },
  });

/** Anyone: the draw to show now, and last month's while its prize is still being settled. */
exports.getCurrentSweepstakes = async (req, res, next) => {
  try {
    const { current, previous } = await Sweepstakes.getCurrentSweepstakes();
    if (!current) return res.status(404).json({ success: false, message: 'No draw is open right now' });
    return res.json({ success: true, data: { ...view(current), previous: previous ? view(previous) : null } });
  } catch (error) {
    return next(error);
  }
};

/** Staff: every draw. */
exports.getAllSweepstakes = reply(async () => {
  const draws = await Sweepstakes.find().sort({ month: -1 });
  return Promise.all(
    draws.map(async (s) => ({
      ...view(s),
      winnerId: s.winnerId,
      drawnAt: s.drawnAt,
      eligibleParticipants: s.eligibleParticipants,
      canDrawAgain: await canDrawAgain(s),
    }))
  );
});

/** A member: did I win? */
exports.checkWinner = reply(async (req) => {
  const draw = await findDraw(req.params.id);
  if (!draw.winnerId) return { drawn: false, winner: null };
  if (!same(draw.winnerId, req.user.id)) return { drawn: true, winner: false };

  const claim = await WinnerClaim.findOne({ sweepstakesId: draw._id, winnerId: req.user.id }).lean();
  return {
    drawn: true,
    winner: true,
    prizeAmount: draw.prizeAmount,
    prizeAmountDollars: draw.prizeAmountDollars,
    claimDeadline: draw.claimDeadline,
    claimStatus: claim?.status || null,
    rejectionReason: claim?.status === 'rejected' ? claim.rejectionReason : null,
    canClaim: draw.canWinnerClaim() && (!claim || (claim.status === 'rejected' && !claim.final)),
  };
});

/** The winner: where the money should go. After being asked to fix something, it can be sent again. */
exports.claimPrize = reply(async (req) => {
  const draw = await findDraw(req.params.id);
  const userId = req.user.id;
  if (!same(draw.winnerId, userId)) throw new DrawError('This prize isn’t yours to claim', 403, 'NOT_THE_WINNER');
  if (!draw.canWinnerClaim()) {
    throw new DrawError(draw.status === 'claimed' ? 'This prize has already been paid' : 'The time to claim this prize has passed', 409, 'CLAIM_CLOSED');
  }

  const { over18, state } = req.body;
  if (over18 !== true) throw new DrawError('You have to be 18 or older to claim this prize', 400, 'CONFIRM_AGE');
  if (!text(state, 60)) throw new DrawError('Choose the state you live in', 400, 'STATE_REQUIRED');
  if (isExcludedState(state)) {
    throw new DrawError(`We can’t pay prizes to people who live in ${Object.values(EXCLUDED_STATES).join(', ').replace(/, ([^,]*)$/, ' or $1')}`, 403, 'STATE_EXCLUDED');
  }

  const accountName = text(req.body.accountName, 100);
  const bankName = text(req.body.bankName, 100);
  const routingNumber = String(req.body.routingNumber ?? '').replace(/[\s-]/g, '');
  const accountNumber = String(req.body.accountNumber ?? '').replace(/[\s-]/g, '');
  if (accountName.length < 2) throw new DrawError('Enter the name on the account', 400, 'ACCOUNT_NAME');
  if (!bankName) throw new DrawError('Enter your bank’s name', 400, 'BANK_NAME');
  if (!isRoutingNumber(routingNumber)) throw new DrawError('That routing number isn’t right. Check it against your bank’s site', 400, 'ROUTING_NUMBER');
  if (!/^\d{4,17}$/.test(accountNumber)) throw new DrawError('That account number isn’t right. Check it and try again', 400, 'ACCOUNT_NUMBER');

  const details = {
    status: 'pending',
    claimedAt: new Date(),
    prizeAmount: draw.prizeAmount,
    paymentMethod: 'bank_transfer',
    residenceState: text(state, 60),
    confirmedAdult: true,
    rejectionReason: null,
    paymentDetails: {
      accountName,
      bankName,
      routingNumber: encryptField(routingNumber),
      accountNumber: encryptField(accountNumber),
      accountLast4: accountNumber.slice(-4),
    },
  };

  const one = { sweepstakesId: draw._id, winnerId: userId };
  let claim = await WinnerClaim.findOneAndUpdate({ ...one, status: 'rejected', final: { $ne: true } }, { $set: details }, { new: true });
  if (!claim) {
    const user = await User.findById(userId).select('email').lean();
    try {
      claim = await WinnerClaim.create({ ...one, winnerEmail: user.email, ...details });
    } catch (error) {
      if (error.code === 11000) throw new DrawError('We already have your claim', 409, 'ALREADY_CLAIMED');
      throw error;
    }
  }
  return { claimId: claim._id, status: claim.status, prizeAmount: claim.prizeAmountDollars };
}, 201);

/** Staff: set up a month's draw. */
exports.createSweepstakes = reply(async (req) => {
  const { month, prizeAmount } = req.body;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw new DrawError('Choose a month', 400, 'MONTH');
  if (!Number.isInteger(prizeAmount) || prizeAmount < 100 || prizeAmount > 100000000) {
    throw new DrawError('Enter a prize between $1 and $1,000,000', 400, 'PRIZE');
  }
  const dates = Sweepstakes.datesFor(month);
  if (dates.entryEndDate <= new Date()) throw new DrawError('That month is over. Choose this month or a later one', 400, 'MONTH_OVER');

  const taken = new DrawError('That month already has a draw', 409, 'MONTH_TAKEN');
  const existing = await Sweepstakes.getByMonth(month);
  if (existing && existing.status !== 'cancelled') throw taken;
  let draw;
  try {
    draw = await Sweepstakes.createMonthly(month, prizeAmount);
  } catch (error) {
    if (error.code === 11000) throw taken;
    throw error;
  }
  await AuditLogger.record({ req, action: 'draw_created', entityType: 'Sweepstakes', entityId: draw._id, description: `Set up the ${draw.title}`, metadata: { month, prize_cents: prizeAmount } });
  return view(draw);
}, 201);

/** Staff: call off a draw that has no winner yet. The month can then be set up again. */
exports.cancelSweepstakes = reply(async (req) => {
  await findDraw(req.params.id);
  const draw = await Sweepstakes.findOneAndUpdate(
    { _id: req.params.id, status: { $in: ['active', 'drawing'] }, winnerId: null },
    { $set: { status: 'cancelled' } },
    { new: true }
  );
  if (!draw) throw new DrawError('This draw already has a winner or was cancelled', 409, 'NOT_OPEN');
  await AuditLogger.record({ req, action: 'draw_cancelled', entityType: 'Sweepstakes', entityId: draw._id, description: `Cancelled the ${draw.title}` });
  return view(draw);
});

/** Staff: pick the winner. Always at random, and only once entries have closed. */
exports.selectWinner = reply(async (req) => {
  const draw = await findDraw(req.params.id);
  const again = await canDrawAgain(draw);
  if (!again) {
    if (draw.winnerId) throw new DrawError('This draw already has a winner', 409, 'ALREADY_DRAWN');
    if (!['active', 'drawing'].includes(draw.status)) throw new DrawError('This draw was cancelled', 409, 'CANCELLED');
    if (new Date() <= draw.entryEndDate) throw new DrawError('You can pick a winner once entries close', 409, 'STILL_OPEN');
  }

  const before = draw.winnerId;
  if (before) draw.passedOver = [...(draw.passedOver || []), before];
  const who = entrants(draw);
  const count = await User.countDocuments(who);
  const [winner] = count ? await User.find(who).sort({ _id: 1 }).skip(crypto.randomInt(count)).limit(1).select('_id').lean() : [];
  if (!winner) throw new DrawError('Nobody who joined in time can win this draw', 409, 'NOBODY_ELIGIBLE');

  const now = new Date();
  const least = new Date(now.getTime() + CLAIM_DAYS * 24 * 60 * 60 * 1000);
  const drawn = await Sweepstakes.findOneAndUpdate(
    { _id: draw._id, status: draw.status, winnerId: before },
    {
      $set: {
        winnerId: winner._id,
        status: 'completed',
        drawnAt: now,
        drawnByAdmin: req.user.id,
        drawMethod: 'random_selection',
        eligibleParticipants: count,
        claimDeadline: draw.claimDeadline > least ? draw.claimDeadline : least,
      },
      ...(before ? { $push: { passedOver: before } } : {}),
    },
    { new: true }
  );
  if (!drawn) throw new DrawError('This draw already has a winner', 409, 'ALREADY_DRAWN');
  if (before) await WinnerClaim.updateMany({ sweepstakesId: draw._id, winnerId: before }, { $unset: FORGET_ACCOUNT });

  await AuditLogger.record({ req, action: 'draw_winner_picked', entityType: 'Sweepstakes', entityId: draw._id, description: `Picked the ${draw.title} winner at random`, metadata: { winner_id: String(winner._id), entrants: count, again: !!before } });
  notice('draw_won', drawn);
  return { ...view(drawn), winnerId: drawn.winnerId, eligibleParticipants: count };
});

/** Staff: the claim, with the bank account in full while there is still money to send. */
exports.getClaimsForSweepstakes = reply(async (req) => {
  const draw = await findDraw(req.params.id);
  const claims = await WinnerClaim.find({ sweepstakesId: draw._id }).populate('winnerId', 'display_name').sort({ createdAt: -1 });
  if (claims.some((c) => c.paymentDetails?.accountNumber)) {
    await AuditLogger.record({ req, action: 'draw_claim_viewed', entityType: 'Sweepstakes', entityId: draw._id, description: `Opened the bank details for the ${draw.title}` });
  }
  return {
    sweepstakesId: draw._id,
    month: draw.month,
    prizeAmount: draw.prizeAmountDollars,
    claims: claims.map((c) => {
      const p = c.paymentDetails || {};
      return {
        id: c._id,
        winnerId: c.winnerId?._id || null,
        winnerName: c.winnerId?.display_name || null,
        winnerEmail: c.winnerEmail,
        prizeAmount: c.prizeAmountDollars,
        status: c.status,
        final: !!c.final,
        claimedAt: c.claimedAt,
        approvedAt: c.approvedAt,
        paidAt: c.paidAt,
        rejectionReason: c.rejectionReason,
        paymentMethod: c.paymentMethod,
        residenceState: c.residenceState,
        confirmedAdult: !!c.confirmedAdult,
        paymentDetails: {
          accountName: p.accountName,
          bankName: p.bankName,
          routingNumber: maybeDecrypt(p.routingNumber),
          accountNumber: p.accountNumber ? maybeDecrypt(p.accountNumber) : p.accountLast4 ? `Ends in ${p.accountLast4}` : null,
        },
      };
    }),
  };
});

/** Moves a claim on, once, and only from the state it should be in. */
async function moveClaim(req, from, change, done) {
  const draw = await findDraw(req.params.id);
  const { claimId } = req.params;
  const claim = mongoose.isValidObjectId(claimId)
    ? await WinnerClaim.findOneAndUpdate({ _id: claimId, sweepstakesId: draw._id, winnerId: draw.winnerId, status: from }, change, { new: true })
    : null;
  if (!claim) throw new DrawError('This claim has already been dealt with. Refresh the page to see where it is', 409, 'CLAIM_MOVED');
  await AuditLogger.record({ req, action: `draw_claim_${done}`, entityType: 'WinnerClaim', entityId: claim._id, description: `Marked the ${draw.title} claim ${done}`, metadata: { prize_cents: claim.prizeAmount } });
  return { draw, claim };
}

exports.approveClaim = reply(async (req) => {
  const { draw, claim } = await moveClaim(req, 'pending', { $set: { status: 'approved', approvedAt: new Date(), approvedByAdmin: req.user.id } }, 'approved');
  notice('draw_claim_approved', draw);
  return { claimId: claim._id, status: claim.status, approvedAt: claim.approvedAt };
});

/** Ask the winner to fix something, or with `final`, say they can't have the prize. */
exports.rejectClaim = reply(async (req) => {
  const reason = text(req.body.rejectionReason, 500);
  const final = req.body.final === true;
  if (reason.length < 5) throw new DrawError('Say why, so the winner knows', 400, 'REASON');
  const { draw, claim } = await moveClaim(req, 'pending', { $set: { status: 'rejected', rejectionReason: reason, final }, $unset: FORGET_ACCOUNT }, 'rejected');

  // Someone asked to fix a claim near the deadline still gets time to do it.
  if (!final) {
    const least = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    if (draw.claimDeadline < least) {
      draw.claimDeadline = least;
      await Sweepstakes.updateOne({ _id: draw._id, winnerId: draw.winnerId }, { $max: { claimDeadline: least } });
    }
  }
  notice('draw_claim_rejected', draw, { reason, final });
  return { claimId: claim._id, status: claim.status, rejectionReason: claim.rejectionReason };
});

/** Staff have sent the money. */
exports.markPaid = reply(async (req) => {
  const { draw, claim } = await moveClaim(req, 'approved', { $set: { status: 'claimed', paidAt: new Date() }, $unset: FORGET_ACCOUNT }, 'paid');
  await Sweepstakes.updateOne({ _id: draw._id }, { $set: { status: 'claimed' } });
  notice('draw_paid', draw, { ending: claim.paymentDetails?.accountLast4 });
  return { claimId: claim._id, status: claim.status, paidAt: claim.paidAt };
});
