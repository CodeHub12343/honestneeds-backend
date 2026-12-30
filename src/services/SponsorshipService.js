const crypto = require('crypto');
const mongoose = require('mongoose');
const Sponsorship = require('../models/Sponsorship');
const BusinessProfile = require('../models/BusinessProfile');
const NotificationDispatcher = require('./NotificationDispatcher');
const { findTierById } = require('../config/sponsorshipTiers');
const { calculateSponsorshipFees, generateAdminTasks } = require('../utils/feeEngine');
const { emailReady, sendSponsorEmail } = require('../utils/emailService');
const webAddress = require('../utils/webAddress');
const winstonLogger = require('../utils/winstonLogger');

const stripe = require('stripe')(process.env.STRIPE_API_KEY);

class SponsorshipError extends Error {
  constructor(message, statusCode = 400, code = 'SPONSORSHIP_ERROR') {
    super(message);
    this.name = 'SponsorshipError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Levels this price and up are for businesses and groups. */
const BUSINESS_FROM = 1000;
const SOCIAL = ['facebook', 'instagram', 'linkedin', 'twitter'];
const site = () => (process.env.FRONTEND_URL || 'http://localhost:3000').split(',')[0].trim().replace(/\/+$/, '');
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const notFound = () => new SponsorshipError('We couldn’t find that sponsorship', 404, 'NOT_FOUND');

/**
 * Sponsors don't need an account, so the address Stripe sends them back to carries a
 * private key. The owner's login, or staff, works as well.
 */
function mayOpen(sponsorship, { user, key }) {
  if (user && (user.roles?.includes('admin') || (sponsorship.userId && String(sponsorship.userId) === String(user.id)))) return true;
  const a = Buffer.from(String(sponsorship.accessKey || ''));
  const b = Buffer.from(typeof key === 'string' ? key : '');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function find(id) {
  const sponsorship = mongoose.isValidObjectId(id) ? await Sponsorship.findById(id).select('+accessKey') : null;
  if (!sponsorship) throw notFound();
  return sponsorship;
}

class SponsorshipService {
  /** Records who is sponsoring and opens Stripe's payment page. */
  static async start({ tierId, sponsorName, businessName, email }, user) {
    const tier = findTierById(tierId);
    if (!tier) throw new SponsorshipError('We don’t have that level. Choose another one', 400, 'INVALID_TIER');
    const name = text(sponsorName, 100);
    const business = text(businessName, 120);
    const address = text(email, 254).toLowerCase();
    if (!name) throw new SponsorshipError('Enter your name', 400, 'NAME_REQUIRED');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new SponsorshipError('Enter an email address, such as you@example.com', 400, 'EMAIL_INVALID');
    if (tier.price >= BUSINESS_FROM && !business) throw new SponsorshipError('This level needs a business or group name', 400, 'BUSINESS_REQUIRED');

    // Only ever the sponsor's own business, whatever the request says.
    const own = user ? await BusinessProfile.findOne({ user_id: user.id, deleted_at: null }).select('_id').lean() : null;
    const { platformFee, netAmount } = calculateSponsorshipFees(tier.price);
    const accessKey = crypto.randomBytes(24).toString('hex');

    const sponsorship = await Sponsorship.create({
      userId: user?.id || null,
      businessId: own?._id || null,
      tierId: tier.id,
      tierName: tier.name,
      grossAmount: tier.price,
      platformFee,
      netAmount,
      repaymentTotal: tier.repayment || null,
      minMonthlyPayment: tier.minMonthlyPayment || null,
      partnershipYears: tier.partnershipYears || null,
      isRecurring: false,
      paymentMethod: 'stripe',
      sponsorName: name,
      businessName: business,
      email: address,
      status: 'pending_payment',
      adminTasks: generateAdminTasks(tier, business || name),
      accessKey,
    });

    try {
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: [
          {
            price_data: {
              currency: 'usd',
              product_data: { name: `Honest Need sponsorship: ${tier.name}`, description: tier.benefits.slice(0, 3).join(', ') },
              unit_amount: Math.round(tier.price * 100),
            },
            quantity: 1,
          },
        ],
        mode: 'payment',
        success_url: `${site()}/sponsorships/onboard/${sponsorship._id}?key=${accessKey}`,
        cancel_url: `${site()}/sponsorships/checkout/${tier.id}`,
        customer_email: address,
        metadata: { sponsorshipId: String(sponsorship._id), type: 'sponsorship' },
      });
      await Sponsorship.updateOne({ _id: sponsorship._id }, { $set: { stripeSessionId: session.id } });
      return { sponsorshipId: sponsorship._id, url: session.url };
    } catch (error) {
      // Nobody can pay this one, so it shouldn't sit in the staff list.
      await Sponsorship.deleteOne({ _id: sponsorship._id, status: 'pending_payment' });
      winstonLogger.error('Could not open a sponsorship payment', { error: error.message, tierId });
      throw new SponsorshipError('We couldn’t open the payment page. You haven’t been charged. Try again', 502, 'PAYMENT_PAGE_FAILED');
    }
  }

  /** The money is in. Safe to call twice: only the first call moves it on and says thank you. */
  static async markPaid(id, { sessionId, paymentIntent } = {}) {
    const intent = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id;
    const paid = await Sponsorship.findOneAndUpdate(
      { _id: id, status: 'pending_payment' },
      { $set: { status: 'pending_onboarding', paymentVerifiedByAdmin: true, paidAt: new Date(), ...(sessionId && { stripeSessionId: sessionId }), ...(intent && { stripePaymentIntentId: intent }) } },
      { new: true }
    ).select('+accessKey');
    if (!paid) return null;

    if (paid.userId) {
      NotificationDispatcher.notify({
        userId: paid.userId,
        type: 'sponsorship_paid',
        data: { sponsorship_id: paid._id, tier_name: paid.tierName, amount: paid.grossAmount },
        overrides: { channels: ['in_app'] },
      });
    }
    if (await emailReady().catch(() => false)) {
      sendSponsorEmail(paid.email, paid.sponsorName, `$${paid.grossAmount.toLocaleString('en-US')}`, `${site()}/sponsorships/onboard/${paid._id}?key=${paid.accessKey}`).catch((error) =>
        winstonLogger.warn('A sponsor’s thank-you email wasn’t sent', { sponsorshipId: String(paid._id), error: error.message })
      );
    }
    return paid;
  }

  /** What the sponsor sees while finishing. Asks Stripe itself if its message hasn't arrived. */
  static async view(id, who) {
    let sponsorship = await find(id);
    if (!mayOpen(sponsorship, who)) throw notFound();
    if (sponsorship.status === 'pending_payment' && sponsorship.stripeSessionId) {
      try {
        const session = await stripe.checkout.sessions.retrieve(sponsorship.stripeSessionId);
        if (session?.payment_status === 'paid') {
          await this.markPaid(sponsorship._id, { sessionId: session.id, paymentIntent: session.payment_intent });
          sponsorship = await find(id);
        }
      } catch (error) {
        winstonLogger.warn('Could not ask Stripe about a sponsorship', { sponsorshipId: String(id), error: error.message });
      }
    }
    const { status, tierId, tierName, grossAmount, businessName, sponsorName } = sponsorship;
    return { _id: sponsorship._id, status, tierId, tierName, grossAmount, businessName, sponsorName };
  }

  /** The words and links for the plaque. Puts it on the wall. */
  static async finish(id, body, who) {
    const sponsorship = await find(id);
    if (!mayOpen(sponsorship, who)) throw notFound();

    const logoUrl = webAddress(body.logoUrl);
    const websiteUrl = webAddress(body.websiteUrl);
    if (logoUrl === null) throw new SponsorshipError('Check the link to your logo', 400, 'LOGO_INVALID');
    if (websiteUrl === null) throw new SponsorshipError('Check your website address', 400, 'WEBSITE_INVALID');
    const socialLinks = {};
    for (const key of SOCIAL) {
      const link = webAddress(body.socialLinks?.[key]);
      if (link === null) throw new SponsorshipError('Check your social links', 400, 'SOCIAL_INVALID');
      socialLinks[key] = link;
    }

    const now = new Date();
    let expiresAt = null;
    if (sponsorship.partnershipYears) {
      expiresAt = new Date(now);
      expiresAt.setFullYear(now.getFullYear() + sponsorship.partnershipYears);
    }
    const live = await Sponsorship.findOneAndUpdate(
      { _id: sponsorship._id, status: 'pending_onboarding' },
      {
        $set: {
          logoUrl, websiteUrl, socialLinks,
          tagline: text(body.tagline, 160),
          missionStatement: text(body.missionStatement, 500),
          referralSource: text(body.referralSource, 40),
          status: 'active', isLive: true, activatedAt: now, expiresAt,
        },
      },
      { new: true }
    );
    if (!live) {
      throw new SponsorshipError(
        sponsorship.status === 'pending_payment' ? 'Your payment isn’t confirmed yet. Wait a moment and try again' : 'This plaque is already finished',
        409,
        'INVALID_STATUS'
      );
    }
    if (live.businessId) {
      await BusinessProfile.updateOne(
        { _id: live.businessId },
        { $inc: { 'stats.sponsorships_count': 1, 'stats.total_sponsored_cents': Math.round(live.grossAmount * 100) } }
      ).catch((error) => winstonLogger.warn('A business’s sponsorship total wasn’t updated', { error: error.message }));
    }
    return { sponsorshipId: live._id, status: live.status };
  }

  /** The wall. A person who sponsors without a business is listed by their own name. */
  static async wall() {
    const sponsors = await Sponsorship.find({ isLive: true, status: 'active', $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] })
      .select('tierName tierId businessName sponsorName logoUrl websiteUrl tagline')
      .sort({ grossAmount: -1, activatedAt: 1 })
      .lean();
    return sponsors.map(({ sponsorName, ...x }) => ({ ...x, businessName: x.businessName || sponsorName }));
  }

  // ── Staff ────────────────────────────────────────────────────

  static async adminList({ status, tierGroup } = {}) {
    const filter = {};
    if (typeof status === 'string' && status && status !== 'all') filter.status = status;
    if (tierGroup === 'individual') filter.grossAmount = { $lt: 5000 };
    else if (tierGroup === 'organization') filter.grossAmount = { $gte: 5000 };

    const [sponsorships, [sum]] = await Promise.all([
      Sponsorship.find(filter).sort({ createdAt: -1 }).lean(),
      Sponsorship.aggregate([
        {
          $group: {
            _id: null,
            totalActive: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
            // Only money that arrived counts
            totalGrossRevenue: { $sum: { $cond: [{ $eq: ['$status', 'pending_payment'] }, 0, '$grossAmount'] } },
            totalPlatformFees: { $sum: { $cond: [{ $eq: ['$status', 'pending_payment'] }, 0, '$platformFee'] } },
            pendingVerification: { $sum: { $cond: [{ $eq: ['$status', 'pending_payment'] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const { _id, ...stats } = sum || { totalActive: 0, totalGrossRevenue: 0, totalPlatformFees: 0, pendingVerification: 0 };
    return { sponsorships, stats };
  }

  /** Staff saw the money arrive some other way than Stripe telling us. */
  static async confirmPayment(id) {
    const sponsorship = await find(id);
    if (sponsorship.status !== 'pending_payment') throw new SponsorshipError('This payment is already checked', 409, 'ALREADY_PAID');
    await this.markPaid(sponsorship._id);
    return { sponsorshipId: sponsorship._id, paymentVerifiedByAdmin: true };
  }

  static async completeTask(id, index) {
    const sponsorship = await find(id);
    const task = Number.isInteger(index) ? sponsorship.adminTasks[index] : null;
    if (!task) throw new SponsorshipError('We couldn’t find that task', 404, 'TASK_NOT_FOUND');
    if (!task.isComplete) {
      task.isComplete = true;
      task.completedAt = new Date();
      await sponsorship.save();
    }
    return { sponsorshipId: sponsorship._id, task };
  }

  /** Takes a live plaque down, or puts a paused one back up. */
  static async togglePause(id) {
    const sponsorship = await find(id);
    const [from, to] = sponsorship.status === 'suspended' ? ['suspended', 'active'] : ['active', 'suspended'];
    const moved = await Sponsorship.findOneAndUpdate({ _id: sponsorship._id, status: from }, { $set: { status: to, isLive: to === 'active' } }, { new: true });
    if (!moved) throw new SponsorshipError('Only a live sponsorship can be paused', 409, 'INVALID_STATUS');
    return { sponsorshipId: moved._id, status: moved.status, isLive: moved.isLive };
  }

  /** Partnerships that have run their full time come off the wall. */
  static async expireOld() {
    const { modifiedCount } = await Sponsorship.updateMany({ status: { $in: ['active', 'suspended'] }, expiresAt: { $ne: null, $lte: new Date() } }, { $set: { status: 'expired', isLive: false } });
    return { expired: modifiedCount };
  }
}

module.exports = SponsorshipService;
module.exports.SponsorshipError = SponsorshipError;
