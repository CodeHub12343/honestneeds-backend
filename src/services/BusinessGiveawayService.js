/**
 * Businesses give things away, members enter for free, and winners are picked at random
 * once entries close. Each prize is a GiveawayClaim that the winner claims and the
 * business sends.
 */

const crypto = require('crypto');
const BusinessGiveaway = require('../models/BusinessGiveaway');
const GiveawayClaim = require('../models/GiveawayClaim');
const BusinessProfile = require('../models/BusinessProfile');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const NotificationDispatcher = require('./NotificationDispatcher');
const { outOfSight, isInSight, isOurPicture } = require('./businessAccess');
const winstonLogger = require('../utils/winstonLogger');

class GiveawayError extends Error {
  constructor(message, statusCode = 400, code = 'GIVEAWAY_ERROR') {
    super(message);
    this.name = 'GiveawayError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const SHOP = 'business_name slug logo_url is_verified';
const DRAWN = ['drawing_complete', 'fulfilled'];
const nameOf = (user, fallback = 'Someone') => user?.display_name || user?.username || fallback;
const notFound = () => new GiveawayError('We couldn’t find that giveaway', 404, 'GIVEAWAY_NOT_FOUND');
const canWin = { deleted_at: null, blocked: { $ne: true } };

/** Everyone has the same chance. */
function shuffle(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Why this member can't enter: 'verify', 'give' or null when they can. */
async function entryBlock(requirement, userId) {
  if (requirement === 'verified_user') {
    return (await User.exists({ _id: userId, verification_status: 'verified' })) ? null : 'verify';
  }
  if (requirement === 'donor') {
    return (await Transaction.exists({ supporter_id: userId, transaction_type: 'donation', status: { $in: ['verified', 'approved'] } })) ? null : 'give';
  }
  return null;
}

/** Only what the form sends; anything else is left alone. */
function tidy(data, now = null) {
  const out = {};
  for (const key of ['title', 'description']) if (data[key] !== undefined) out[key] = data[key].trim();
  for (const key of ['giveaway_type', 'estimated_value_cents', 'winners_count', 'entry_requirement', 'ends_at']) {
    if (data[key] !== undefined && data[key] !== null) out[key] = data[key];
  }
  if (data.image_url !== undefined && data.image_url !== now?.image_url) {
    if (data.image_url && !isOurPicture(data.image_url)) throw new GiveawayError('Add that picture again. Something went wrong with the upload', 400, 'INVALID_PICTURE');
    out.image_url = data.image_url || '';
    out.image_public_id = data.image_url ? String(data.image_public_id || '').slice(0, 200) : '';
  }
  return out;
}

/** Giveaways whose owner is being told right now, and whether someone else entered meanwhile. */
const telling = new Map();

class BusinessGiveawayService {
  /** @private A suspended business can still send prizes it owes. */
  static async _requireOwnBusiness(userId, evenSuspended = false) {
    const profile = await BusinessProfile.findOne({ user_id: userId, deleted_at: null });
    if (!profile) throw new GiveawayError('Set up your business page first', 403, 'NO_BUSINESS_PROFILE');
    if (profile.status === 'suspended' && !evenSuspended) throw new GiveawayError('Your business page is switched off', 403, 'BUSINESS_SUSPENDED');
    return profile;
  }

  /** @private */
  static async _loadOwned(userId, giveawayId, { evenSuspended = false, entries = false } = {}) {
    const profile = await this._requireOwnBusiness(userId, evenSuspended);
    const giveaway = await BusinessGiveaway.findOne({ _id: giveawayId, deleted_at: null }).select(entries ? '' : '-entries');
    if (!giveaway) throw notFound();
    if (String(giveaway.business_id) !== String(profile._id)) throw new GiveawayError('That giveaway belongs to another business', 403, 'FORBIDDEN');
    return { giveaway, profile };
  }

  // ── Business-side ────────────────────────────────────────────

  static async create(userId, data = {}) {
    const profile = await this._requireOwnBusiness(userId);
    const giveaway = await BusinessGiveaway.create({ ...tidy(data), business_id: profile._id, posted_by: userId, status: 'draft' });
    winstonLogger.info('🎁 Business giveaway created', { businessId: String(profile._id), giveawayId: String(giveaway._id) });
    return giveaway.getPublicView();
  }

  /** Once people can enter, what they were promised doesn't change. */
  static async update(userId, giveawayId, updates = {}) {
    const { giveaway } = await this._loadOwned(userId, giveawayId);
    const saved = await BusinessGiveaway.findOneAndUpdate({ _id: giveawayId, status: 'draft' }, { $set: tidy(updates, giveaway) }, { new: true, runValidators: true }).select('-entries');
    if (!saved) throw new GiveawayError('Only drafts can be changed', 409, 'NOT_A_DRAFT');
    return saved.getPublicView();
  }

  /** Opens a draft so people can enter. */
  static async publish(userId, giveawayId) {
    const { giveaway, profile } = await this._loadOwned(userId, giveawayId);
    if (profile.status !== 'active') throw new GiveawayError('Your business is hidden. Show it to everyone first, so people can enter', 409, 'BUSINESS_HIDDEN');
    if (giveaway.status === 'draft' && giveaway.ends_at <= new Date()) throw new GiveawayError('The end time has passed. Edit the draft and choose a new one', 400, 'INVALID_END_DATE');
    const open = await BusinessGiveaway.findOneAndUpdate({ _id: giveawayId, status: 'draft' }, { $set: { status: 'active', starts_at: new Date() } }, { new: true }).select('-entries');
    if (!open) throw new GiveawayError('This giveaway is already open or finished', 409, 'INVALID_STATE');
    await BusinessProfile.updateOne({ _id: profile._id }, { $inc: { 'stats.giveaways_count': 1 } });
    return open.getPublicView();
  }

  static async cancel(userId, giveawayId) {
    const { profile } = await this._loadOwned(userId, giveawayId);
    const before = await BusinessGiveaway.findOneAndUpdate({ _id: giveawayId, status: { $in: ['draft', 'active'] } }, { $set: { status: 'cancelled' } });
    if (!before) throw new GiveawayError('You can’t cancel this now', 409, 'INVALID_STATE');
    if (before.status === 'active') {
      await BusinessProfile.updateOne({ _id: profile._id, 'stats.giveaways_count': { $gt: 0 } }, { $inc: { 'stats.giveaways_count': -1 } });
      NotificationDispatcher.notifyMany(
        before.entries.map((e) => e.user_id),
        { type: 'giveaway_cancelled', data: { giveaway_id: before._id, giveaway_title: before.title, business_name: profile.business_name } }
      )?.catch?.(() => {});
    }
    before.status = 'cancelled';
    return before.getPublicView();
  }

  /**
   * Picks winners at random once entries have closed. Run again later, it gives prizes
   * nobody claimed in time to other people who entered.
   */
  static async drawWinners(userId, giveawayId) {
    const { giveaway, profile } = await this._loadOwned(userId, giveawayId, { entries: true });
    const again = DRAWN.includes(giveaway.status);
    if (!again && giveaway.status !== 'active') throw new GiveawayError('Open this giveaway first', 409, 'INVALID_STATE');
    if (!again && giveaway.ends_at > new Date()) throw new GiveawayError('You can pick winners once entries have closed', 409, 'NOT_ENDED');
    if (!giveaway.entries.length) throw new GiveawayError('Nobody has entered yet', 400, 'NO_ENTRIES');

    if (again) await this._expireLate({ giveaway_id: giveaway._id });
    const claims = again ? await GiveawayClaim.find({ giveaway_id: giveaway._id }).select('winner_id status').lean() : [];
    const places = giveaway.winners_count - claims.filter((c) => c.status !== 'expired').length;
    if (again && (places < 1 || !claims.some((c) => c.status === 'expired'))) throw new GiveawayError('You’ve already picked the winners', 409, 'ALREADY_DRAWN');

    const had = new Set(claims.map((c) => String(c.winner_id)));
    const entrants = giveaway.entries.map((e) => e.user_id).filter((id) => !had.has(String(id)));
    const able = await User.find({ _id: { $in: entrants }, ...canWin }).distinct('_id');
    if (!able.length) throw new GiveawayError(again ? 'Everyone who entered has already had a turn' : 'Everyone who entered has since closed their account', 409, 'NO_ENTRIES');
    const winners = shuffle(able).slice(0, places);

    // Only one draw can take this step, however many times the button is pressed.
    const step = await BusinessGiveaway.updateOne({ _id: giveaway._id, status: giveaway.status, drawn_at: giveaway.drawn_at }, { $set: { status: 'drawing_complete', drawn_at: new Date() } });
    if (!step.modifiedCount) throw new GiveawayError('You’ve already picked the winners', 409, 'ALREADY_DRAWN');
    let made;
    try {
      made = await GiveawayClaim.insertMany(winners.map((winner_id) => ({ giveaway_id: giveaway._id, business_id: giveaway.business_id, winner_id })));
    } catch (error) {
      // Nobody has been told yet, so put it back as it was.
      await GiveawayClaim.deleteMany({ giveaway_id: giveaway._id, winner_id: { $in: winners } });
      await BusinessGiveaway.updateOne({ _id: giveaway._id }, { $set: { status: giveaway.status, drawn_at: giveaway.drawn_at } });
      throw error;
    }
    winstonLogger.info('🎁 Giveaway winners drawn', { giveawayId: String(giveaway._id), winners: made.length, again });

    for (const claim of made) {
      NotificationDispatcher.notify({
        userId: claim.winner_id,
        type: 'giveaway_won',
        data: { giveaway_id: giveaway._id, giveaway_title: giveaway.title, business_name: profile.business_name, claim_id: claim._id, claim_by: claim.claim_deadline },
      });
    }
    return { winners: made.map((c) => ({ claim_id: String(c._id), status: c.status })) };
  }

  /** @private Prizes whose time to claim has run out. */
  static _expireLate(which) {
    return GiveawayClaim.updateMany({ ...which, status: 'pending_claim', claim_deadline: { $lt: new Date() } }, { $set: { status: 'expired' } });
  }

  /** The business says a prize was sent, used or received. */
  static async fulfilClaim(userId, claimId, { tracking_reference = null, mark = 'fulfilled' } = {}) {
    const profile = await this._requireOwnBusiness(userId, true);
    const from = { shipped: ['claimed'], redeemed: ['claimed'], fulfilled: ['claimed', 'shipped', 'redeemed'] }[mark];
    if (!from) throw new GiveawayError('Choose what happened to the prize', 400, 'INVALID_STATE');
    const code = typeof tracking_reference === 'string' ? tracking_reference.trim().slice(0, 200) : '';
    const claim = await GiveawayClaim.findOneAndUpdate(
      { _id: claimId, business_id: profile._id, status: { $in: from } },
      { $set: { status: mark, ...(code && { tracking_reference: code }), ...(mark === 'fulfilled' && { fulfilled_at: new Date() }) } },
      { new: true }
    );
    if (!claim) {
      if (await GiveawayClaim.exists({ _id: claimId, business_id: profile._id })) throw new GiveawayError('This prize isn’t waiting for that step', 409, 'INVALID_STATE');
      throw new GiveawayError('We couldn’t find that prize', 404, 'CLAIM_NOT_FOUND');
    }
    if (mark === 'fulfilled') {
      await this._expireLate({ giveaway_id: claim.giveaway_id });
      const waiting = await GiveawayClaim.exists({ giveaway_id: claim.giveaway_id, status: { $nin: ['fulfilled', 'expired'] } });
      if (!waiting) await BusinessGiveaway.updateOne({ _id: claim.giveaway_id, status: 'drawing_complete' }, { $set: { status: 'fulfilled' } });
    }
    const giveaway = await BusinessGiveaway.findById(claim.giveaway_id).select('title').lean();
    NotificationDispatcher.notify({
      userId: claim.winner_id,
      type: 'giveaway_fulfilled',
      data: { giveaway_id: claim.giveaway_id, giveaway_title: giveaway?.title, business_name: profile.business_name, fulfilment_state: mark, tracking_reference: code || undefined },
    });
    return claim.toObject();
  }

  /** Who won, and how many prizes could go to someone else. */
  static async listClaimsForGiveaway(userId, giveawayId) {
    const { giveaway } = await this._loadOwned(userId, giveawayId, { evenSuspended: true });
    await this._expireLate({ giveaway_id: giveaway._id });
    const claims = await GiveawayClaim.find({ giveaway_id: giveawayId }).sort({ created_at: 1, _id: 1 }).populate('winner_id', 'display_name username').lean();
    const unclaimed = claims.some((c) => c.status === 'expired');
    const places = giveaway.winners_count - claims.filter((c) => c.status !== 'expired').length;
    return { claims, can_draw_again: unclaimed && DRAWN.includes(giveaway.status) ? Math.max(0, Math.min(places, giveaway.entries_count - claims.length)) : 0 };
  }

  /** Every giveaway of the caller's business, whatever its state. */
  static async listOwn(userId, { page = 1, limit = 20, status } = {}) {
    const profile = await this._requireOwnBusiness(userId, true);
    const query = { business_id: profile._id, deleted_at: null };
    if (status) query.status = status;
    return this._page(query, { created_at: -1 }, page, limit);
  }

  /** @private */
  static async _page(query, sort, pageAsked, limitAsked) {
    const page = Math.max(1, parseInt(pageAsked, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(limitAsked, 10) || 20));
    const [docs, total] = await Promise.all([
      BusinessGiveaway.find(query)
        .select('-entries')
        .sort({ ...sort, _id: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('business_id', SHOP),
      BusinessGiveaway.countDocuments(query),
    ]);
    return { giveaways: docs.map((d) => d.getPublicView()), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  // ── User / public-side ───────────────────────────────────────

  /** Giveaways people can enter now, ending soonest first. */
  static async browse(opts = {}) {
    const query = { deleted_at: null, status: 'active', ends_at: { $gt: new Date() }, business_id: { $nin: await outOfSight() } };
    if (opts.giveaway_type) query.giveaway_type = String(opts.giveaway_type);
    return this._page(query, { ends_at: 1 }, opts.page, opts.limit);
  }

  /** Drafts are the owner's alone. Cancelled and hidden ones can still be opened by people who entered. */
  static async getById(giveawayId, viewerId = null) {
    const giveaway = await BusinessGiveaway.findOne({ _id: giveawayId, deleted_at: null }).select('-entries').populate('business_id', SHOP);
    if (!giveaway) throw notFound();
    const isOwner = !!viewerId && String(giveaway.posted_by) === String(viewerId);
    const hasEntered = !!viewerId && !isOwner && !!(await BusinessGiveaway.exists({ _id: giveawayId, 'entries.user_id': viewerId }));
    const isPublic = ['active', ...DRAWN].includes(giveaway.status) && (await isInSight(giveaway.business_id?._id));
    if (!isPublic && !isOwner && !hasEntered) throw notFound();

    const view = giveaway.getPublicView();
    if (viewerId) {
      view.has_entered = hasEntered;
      view.is_owner = isOwner;
      view.entry_block = isOwner || hasEntered ? null : await entryBlock(giveaway.entry_requirement, viewerId);
    }
    return view;
  }

  /** One entry each. */
  static async enter(userId, giveawayId) {
    const giveaway = await BusinessGiveaway.findOne({ _id: giveawayId, deleted_at: null }).select('-entries');
    if (!giveaway || giveaway.status === 'draft') throw notFound();
    if (String(giveaway.posted_by) === String(userId)) throw new GiveawayError('You can’t enter your own giveaway', 400, 'OWN_GIVEAWAY');
    if (!giveaway.isOpenForEntry() || !(await isInSight(giveaway.business_id))) throw new GiveawayError('This giveaway isn’t taking entries', 409, 'NOT_OPEN');
    const block = await entryBlock(giveaway.entry_requirement, userId);
    if (block) throw new GiveawayError(block === 'verify' ? 'Prove who you are first, then you can enter' : 'Only people who have given to a campaign can enter', 403, block === 'verify' ? 'REQUIRES_VERIFIED' : 'REQUIRES_DONOR');

    const entered = await BusinessGiveaway.findOneAndUpdate(
      { _id: giveawayId, status: 'active', ends_at: { $gt: new Date() }, 'entries.user_id': { $ne: userId } },
      { $push: { entries: { user_id: userId, entered_at: new Date() } }, $inc: { entries_count: 1 } },
      { new: true, projection: { entries: 0 } }
    );
    if (!entered) throw new GiveawayError('You’ve already entered this giveaway', 409, 'ALREADY_ENTERED');

    this._tellOwner(giveaway);
    return { entered: true, giveaway_id: String(giveawayId) };
  }

  /**
   * One notice that counts up, however many people enter. They go out one at a time
   * with the count as it is then, so people entering together can't leave an old number.
   */
  static async _tellOwner(giveaway) {
    const key = String(giveaway._id);
    if (telling.has(key)) {
      telling.set(key, true);
      return;
    }
    telling.set(key, false);
    try {
      do {
        telling.set(key, false);
        const now = await BusinessGiveaway.findById(giveaway._id).select('entries_count').lean();
        await NotificationDispatcher.notify({
          userId: giveaway.posted_by,
          type: 'giveaway_entry_received',
          data: { giveaway_id: giveaway._id, giveaway_title: giveaway.title, entries: now?.entries_count || 1 },
          overrides: { replaces: { 'data.custom_data.giveaway_id': giveaway._id } },
        });
      } while (telling.get(key));
    } catch (error) {
      winstonLogger.warn('A giveaway owner wasn’t told about an entry', { giveawayId: key, error: error.message });
    } finally {
      telling.delete(key);
    }
  }

  /** The winner says where the prize should go. */
  static async claim(userId, claimId, details = {}) {
    const clean = (key, max) => (typeof details?.[key] === 'string' ? details[key].trim().slice(0, max) : '');
    const fulfilment = { contact_email: clean('contact_email', 254), contact_phone: clean('contact_phone', 40), shipping_address: clean('shipping_address', 500), notes: clean('notes', 1000) };

    const won = await GiveawayClaim.findOne({ _id: claimId, winner_id: userId }).populate('giveaway_id', 'title posted_by giveaway_type');
    if (!won) throw new GiveawayError('We couldn’t find that prize', 404, 'CLAIM_NOT_FOUND');
    if (won.status !== 'pending_claim' && won.status !== 'expired') throw new GiveawayError('You’ve already claimed this prize', 409, 'NOT_CLAIMABLE');
    if (won.status === 'expired' || won.claim_deadline < new Date()) throw new GiveawayError('The time to claim this prize has run out', 409, 'CLAIM_EXPIRED');
    if (!fulfilment.contact_email && !fulfilment.contact_phone) throw new GiveawayError('Give an email or a phone number, so they can reach you', 400, 'CONTACT_REQUIRED');
    if (fulfilment.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fulfilment.contact_email)) throw new GiveawayError('That email doesn’t look right', 400, 'EMAIL_INVALID');
    if (won.giveaway_id?.giveaway_type === 'product' && !fulfilment.shipping_address) throw new GiveawayError('They need an address to send this to', 400, 'ADDRESS_REQUIRED');

    const claim = await GiveawayClaim.findOneAndUpdate(
      { _id: claimId, winner_id: userId, status: 'pending_claim', claim_deadline: { $gt: new Date() } },
      { $set: { fulfilment, status: 'claimed', claimed_at: new Date() } },
      { new: true }
    );
    if (!claim) throw new GiveawayError('You’ve already claimed this prize', 409, 'NOT_CLAIMABLE');

    if (won.giveaway_id?.posted_by) {
      NotificationDispatcher.notify({
        userId: won.giveaway_id.posted_by,
        type: 'giveaway_claimed',
        data: { giveaway_id: claim.giveaway_id, giveaway_title: won.giveaway_id.title, actor_name: nameOf(await User.findById(userId).select('display_name username').lean()), claim_id: claim._id },
      });
    }
    return claim.toObject();
  }

  /** Everything the caller has won. */
  static async listMyClaims(userId, { status } = {}) {
    await this._expireLate({ winner_id: userId });
    const query = { winner_id: userId };
    if (status) query.status = String(status);
    const claims = await GiveawayClaim.find(query)
      .sort({ created_at: -1 })
      .populate('giveaway_id', 'title giveaway_type estimated_value_cents')
      .populate('business_id', 'business_name slug logo_url')
      .lean();
    return { claims };
  }
}

module.exports = BusinessGiveawayService;
module.exports.GiveawayError = GiveawayError;
