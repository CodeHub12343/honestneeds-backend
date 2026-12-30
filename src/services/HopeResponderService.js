/**
 * HopeResponderService (VO-08 Hope Responder Program — "Need Now")
 *
 * Volunteers enrol as Hope Responders with a location and service radius.
 * Anyone can post an emergency "Need Now" request; the service matches nearby,
 * verified, active responders by geo-distance and notifies them. Responders
 * accept, update arrival status, and complete; the requester confirms
 * resolution, which awards the responders volunteer XP.
 */

const VolunteerProfile = require('../models/VolunteerProfile');
const HopeResponderRequest = require('../models/HopeResponderRequest');
const User = require('../models/User');
const VolunteerProgramService = require('./VolunteerProgramService');
const NotificationDispatcher = require('./NotificationDispatcher');
const { VOLUNTEER_XP, HOPE_RESPONDER } = require('../config/volunteerProgram');
const winstonLogger = require('../utils/winstonLogger');

const PEOPLE = [
  { path: 'requester_id', select: 'display_name username profile_picture' },
  { path: 'responders.volunteer_id', select: 'display_name username profile_picture' },
];
const LIVE = () => ({ status: { $in: ['open', 'matched'] }, expires_at: { $gt: new Date() } });

class HopeResponderError extends Error {
  constructor(message, statusCode = 400, code = 'HOPE_RESPONDER_ERROR') {
    super(message);
    this.name = 'HopeResponderError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function toCoordinates(input = {}) {
  const lat = Number(input.latitude ?? input.lat);
  const lng = Number(input.longitude ?? input.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return [lng, lat]; // GeoJSON order
}

class HopeResponderService {
  /**
   * Enrol (or update enrollment of) the caller as a Hope Responder.
   * @param {string} userId
   * @param {Object} data - { latitude, longitude, radius_km, categories }
   */
  static async enroll(userId, data = {}) {
    const profile = await VolunteerProfile.findByUserId(userId);
    if (!profile) {
      throw new HopeResponderError('Make a volunteer profile first', 403, 'NO_VOLUNTEER_PROFILE');
    }

    const coords = toCoordinates(data);
    if (!coords) {
      throw new HopeResponderError('Set the location first', 400, 'INVALID_LOCATION');
    }

    const categories = Array.isArray(data.categories)
      ? data.categories.filter((c) => HOPE_RESPONDER.categories.includes(c))
      : [];

    const wasEnrolled = profile.hope_responder.enrolled;
    profile.hope_responder.enrolled = true;
    // Changing details later doesn't put someone who's off call back on it.
    if (HOPE_RESPONDER.auto_verify && !profile.hope_responder.verified && profile.hope_responder.status !== 'suspended') {
      // Auto-verify: responders go straight to active so they can accept
      // requests immediately (no admin gate). Suspended responders are excluded.
      profile.hope_responder.verified = true;
      profile.hope_responder.status = 'active';
    } else if (profile.hope_responder.status === 'inactive') {
      // Manual mode: stay pending until an admin verifies; preserve any
      // existing active/verified state.
      profile.hope_responder.status = 'pending';
    }
    profile.hope_responder.radius_km = Math.min(200, Math.max(1, Number(data.radius_km) || HOPE_RESPONDER.default_radius_km));
    profile.hope_responder.categories = categories;
    profile.hope_responder.location = { type: 'Point', coordinates: coords };
    if (!wasEnrolled) profile.hope_responder.enrolled_at = new Date();
    // Re-evaluate badges (may grant the hope_responder badge once verified).
    VolunteerProgramService.evaluateBadges(profile);
    await profile.save();

    winstonLogger.info('🚨 Hope Responder enrolled', {
      userId: userId.toString(),
      status: profile.hope_responder.status,
    });

    return profile.hope_responder;
  }

  /**
   * Update responder availability (active/inactive) — only verified responders
   * may go active.
   */
  static async setAvailability(userId, active) {
    const profile = await VolunteerProfile.findByUserId(userId);
    if (!profile || !profile.hope_responder.enrolled) {
      throw new HopeResponderError('Not enrolled as a Hope Responder', 404, 'NOT_ENROLLED');
    }
    if (active && !profile.hope_responder.verified) {
      throw new HopeResponderError('Hope Responder enrollment is not yet verified', 403, 'NOT_VERIFIED');
    }
    if (profile.hope_responder.status === 'suspended') {
      throw new HopeResponderError('Hope Responder enrollment is suspended', 403, 'SUSPENDED');
    }
    profile.hope_responder.status = active ? 'active' : 'pending';
    await profile.save();
    return profile.hope_responder;
  }

  /**
   * Admin verifies a responder's enrollment.
   */
  static async verifyResponder(targetUserId, verified = true) {
    const profile = await VolunteerProfile.findByUserId(targetUserId);
    if (!profile || !profile.hope_responder.enrolled) {
      throw new HopeResponderError('Not enrolled as a Hope Responder', 404, 'NOT_ENROLLED');
    }
    profile.hope_responder.verified = !!verified;
    profile.hope_responder.status = verified ? 'active' : 'pending';
    // Re-evaluate badges (may grant the hope_responder badge).
    VolunteerProgramService.evaluateBadges(profile);
    await profile.save();
    return profile.hope_responder;
  }

  /**
   * Create a Need Now emergency request and dispatch it to nearby responders.
   * @param {string} userId - requester
   * @param {Object} data
   */
  static async createRequest(userId, data = {}) {
    const coords = toCoordinates(data);
    if (!coords) {
      throw new HopeResponderError('Set the location first', 400, 'INVALID_LOCATION');
    }
    if (!HOPE_RESPONDER.categories.includes(data.category)) {
      throw new HopeResponderError('Invalid category', 400, 'INVALID_CATEGORY');
    }

    // Every call alerts people nearby, so one person can't send out dozens.
    const live = await HopeResponderRequest.countDocuments({ requester_id: userId, ...LIVE() });
    if (live >= 3) throw new HopeResponderError('You already have 3 calls for help open. Close one before you ask again.', 409, 'TOO_MANY_OPEN');

    const ttlHours = Math.min(72, Math.max(1, Number(data.expires_in_hours) || 24));

    const request = await HopeResponderRequest.create({
      requester_id: userId,
      campaign_id: data.campaign_id || null,
      title: data.title,
      description: data.description,
      category: data.category,
      urgency: HOPE_RESPONDER.urgency_levels.includes(data.urgency) ? data.urgency : 'high',
      location: { type: 'Point', coordinates: coords },
      address_text: data.address_text || '',
      city: data.city || '',
      responders_needed: Math.min(50, Math.max(1, Number(data.responders_needed) || 1)),
      contact_phone: data.contact_phone || '',
      contact_method: ['phone', 'inApp', 'email'].includes(data.contact_method) ? data.contact_method : 'inApp',
      expires_at: new Date(Date.now() + ttlHours * 60 * 60 * 1000),
    });

    // Dispatch: find matching responders and record how many were notified.
    const matches = await this.findMatchingResponders(request);
    request.notified_count = matches.length;
    await request.save();
    this._tell(matches.map((m) => m.user_id), 'hope_responder_call', request);

    winstonLogger.info('🆘 Need Now request created', {
      requestId: request._id.toString(),
      category: request.category,
      urgency: request.urgency,
      notified: matches.length,
    });

    return { request: this._shape(request.toObject(), userId), notified_responders: matches.length };
  }

  /**
   * Find verified, active responders within range whose categories match (or
   * who accept all categories).
   * @param {Object} request - HopeResponderRequest doc
   * @param {number} [maxRadiusKm]
   */
  static async findMatchingResponders(request, maxRadiusKm = 100) {
    const [lng, lat] = request.location.coordinates;
    const query = {
      status: 'active',
      deleted_at: null,
      'hope_responder.enrolled': true,
      'hope_responder.verified': true,
      'hope_responder.status': 'active',
      'hope_responder.location': {
        $near: {
          $geometry: { type: 'Point', coordinates: [lng, lat] },
          $maxDistance: maxRadiusKm * 1000, // meters
        },
      },
      user_id: { $ne: request.requester_id },
    };

    const candidates = await VolunteerProfile.find(query)
      .select('user_id hope_responder')
      .limit(200)
      .lean();

    // Keep only responders whose own service radius covers the request and whose
    // categories include the request category (empty categories = accept all).
    return candidates.filter((p) => {
      const hr = p.hope_responder || {};
      const responderCoords = hr.location?.coordinates;
      if (!responderCoords) return false;
      const distanceKm = haversineKm(lat, lng, responderCoords[1], responderCoords[0]);
      if (distanceKm > (hr.radius_km || HOPE_RESPONDER.default_radius_km)) return false;
      if (Array.isArray(hr.categories) && hr.categories.length > 0) {
        return hr.categories.includes(request.category);
      }
      return true;
    });
  }

  /**
   * A responder accepts a dispatched request.
   */
  static async acceptRequest(userId, requestId) {
    const profile = await VolunteerProfile.findByUserId(userId);
    if (!profile || !profile.hope_responder.verified || profile.hope_responder.status !== 'active') {
      const h = profile?.hope_responder;
      throw new HopeResponderError(
        h?.status === 'suspended'
          ? 'You can’t answer calls for help at the moment. Contact support if you think that’s wrong'
          : h?.status === 'pending'
            ? 'We’re still checking your details. You can answer calls once that’s done'
            : h?.enrolled
              ? 'Turn yourself on call first'
              : 'Sign up as a Hope Responder first',
        403,
        'NOT_ACTIVE_RESPONDER'
      );
    }

    const me = profile.user_id;
    // A place is only given while there's one left, in one step.
    const mine = { $elemMatch: { volunteer_id: me, status: { $ne: 'withdrawn' } } };
    const before = await HopeResponderRequest.findOneAndUpdate({ _id: requestId }, { $pull: { responders: { volunteer_id: me, status: 'withdrawn' } } }).lean();
    if (!before) throw new HopeResponderError('We couldn’t find that call for help', 404, 'REQUEST_NOT_FOUND');
    const request = await HopeResponderRequest.findOneAndUpdate(
      {
        _id: requestId,
        requester_id: { $ne: me },
        ...LIVE(),
        responders: { $not: mine },
        $expr: { $lt: [{ $size: { $filter: { input: '$responders', cond: { $ne: ['$$this.status', 'withdrawn'] } } } }, '$responders_needed'] },
      },
      {
        $push: { responders: { volunteer_id: me, volunteer_profile_id: profile._id, status: 'accepted', accepted_at: new Date() } },
        $set: { status: 'matched' },
      },
      { new: true }
    )
      .populate(PEOPLE)
      .lean();
    if (!request) {
      if (String(before.requester_id) === String(me)) throw new HopeResponderError('This is your own call for help', 400, 'OWN_REQUEST');
      if (before.responders.some((r) => String(r.volunteer_id) === String(me) && r.status !== 'withdrawn')) {
        throw new HopeResponderError('You’ve already said you’ll help', 409, 'ALREADY_ACCEPTED');
      }
      const over = !['open', 'matched'].includes(before.status) || (before.expires_at && before.expires_at < new Date());
      throw new HopeResponderError(over ? 'This call for help has closed' : 'Enough people are already on their way', 409, 'NOT_ACCEPTING');
    }

    const again = before.responders.some((r) => String(r.volunteer_id) === String(me));
    if (!again) await VolunteerProfile.updateOne({ _id: profile._id }, { $inc: { 'hope_responder.responses_count': 1 } });
    this._tell([before.requester_id], 'hope_responder_accepted', request, me);
    return this._shape(request, me);
  }

  /**
   * A responder updates their en-route/arrival status.
   */
  static async updateResponderStatus(userId, requestId, status) {
    const allowed = ['on_the_way', 'arrived', 'completed', 'withdrawn'];
    if (!allowed.includes(status)) {
      throw new HopeResponderError('Invalid status', 400, 'INVALID_STATUS');
    }
    const from = { on_the_way: ['accepted'], arrived: ['accepted', 'on_the_way'], completed: ['accepted', 'on_the_way', 'arrived'], withdrawn: ['accepted', 'on_the_way', 'arrived'] }[status];
    const request = await HopeResponderRequest.findOneAndUpdate(
      { _id: requestId, status: { $in: ['open', 'matched'] }, responders: { $elemMatch: { volunteer_id: userId, status: { $in: from } } } },
      { $set: { 'responders.$.status': status, ...(status === 'completed' && { 'responders.$.completed_at': new Date() }) } },
      { new: true }
    )
      .populate(PEOPLE)
      .lean();
    if (!request) {
      const found = await HopeResponderRequest.findById(requestId).select('status responders').lean();
      if (!found) throw new HopeResponderError('We couldn’t find that call for help', 404, 'REQUEST_NOT_FOUND');
      if (!found.responders.some((r) => String(r.volunteer_id) === String(userId))) throw new HopeResponderError('Say you’ll help first', 403, 'NOT_RESPONDER');
      throw new HopeResponderError(['open', 'matched'].includes(found.status) ? 'You’ve already told them that' : 'This call for help has closed', 409, 'INVALID_STATE');
    }
    if (status === 'withdrawn' && !request.responders.some((r) => r.status !== 'withdrawn')) {
      // Nobody is coming any more, so it goes back to looking for help.
      await HopeResponderRequest.updateOne({ _id: requestId, status: 'matched', responders: { $not: { $elemMatch: { status: { $ne: 'withdrawn' } } } } }, { $set: { status: 'open' } });
      request.status = 'open';
    }

    const type = { on_the_way: 'hope_responder_on_the_way', arrived: 'hope_responder_arrived', withdrawn: 'hope_responder_withdrew' }[status];
    if (type) this._tell([request.requester_id], type, request, userId);
    return this._shape(request, userId);
  }

  /** Let people know, without holding up whoever pressed the button. */
  static _tell(userIds, type, request, actorId, extra = {}) {
    (async () => {
      const actor = actorId && (await User.findById(actorId).select('display_name username').lean());
      for (const who of userIds) {
        await NotificationDispatcher.notify({
          userId: who?._id ?? who,
          type,
          data: {
            actor_name: actor ? actor.display_name || actor.username || 'A responder' : undefined,
            request_id: String(request._id),
            request_title: request.title,
            category: request.category,
            city: request.city || undefined,
            urgency: request.urgency,
            ...extra,
          },
        });
      }
    })().catch((err) => winstonLogger.warn('Hope Responder notification failed', { type, error: err.message }));
  }

  /**
   * What someone may see of a call. Only the person asking, people who said
   * they'll come, and staff get the exact place, phone number and names.
   * Everyone else gets the area, to within about a kilometer.
   */
  static _shape(r, viewerId, isStaff = false) {
    const id = (x) => String(x?._id ?? x);
    const coming = (r.responders || []).filter((e) => e.status !== 'withdrawn');
    const mine = coming.find((e) => id(e.volunteer_id) === String(viewerId));
    const own = id(r.requester_id) === String(viewerId);
    const inside = own || isStaff || !!mine;
    const { address_text, contact_phone, contact_method, responders, requester_id, location, campaign_id, resolution_note, notified_count, __v, ...open } = r;
    return {
      ...open,
      own,
      my_status: mine ? mine.status : null,
      coming_count: coming.length,
      location: inside ? location : roughly(location),
      responders: own || isStaff ? responders : [],
      ...(inside && { address_text, contact_phone, contact_method, requester_id }),
      ...((own || isStaff) && { notified_count, resolution_note, campaign_id }),
    };
  }

  /**
   * The requester (or an admin) marks the request resolved and awards XP to
   * responders who saw it through.
   */
  static async resolveRequest(userId, requestId, { note = null, isAdmin = false } = {}) {
    const request = await this._close(userId, requestId, isAdmin, {
      status: 'resolved',
      resolved_at: new Date(),
      resolution_note: note ? String(note).slice(0, 1000) : null,
    });
    const credited = request.responders.filter((r) => r.status !== 'withdrawn');
    await Promise.all(
      credited.map((entry) =>
        VolunteerProgramService.credit(entry.volunteer_profile_id, {
          xp: VOLUNTEER_XP.hope_responder_resolved,
          inc: { 'hope_responder.resolved_count': 1 },
        }).catch((err) => winstonLogger.error('Failed to credit Hope Responder', { error: err.message }))
      )
    );
    return this._shape(request, userId, isAdmin);
  }

  static async cancelRequest(userId, requestId, isAdmin = false) {
    return this._shape(await this._close(userId, requestId, isAdmin, { status: 'cancelled' }), userId, isAdmin);
  }

  /** Close a call once, finish off everyone's part in it, and tell them. */
  static async _close(userId, requestId, isAdmin, set) {
    const request = await HopeResponderRequest.findOneAndUpdate(
      { _id: requestId, status: { $in: ['open', 'matched', 'expired'] }, ...(isAdmin ? {} : { requester_id: userId }) },
      { $set: set },
      { new: true }
    );
    if (!request) {
      const found = await HopeResponderRequest.findById(requestId).select('requester_id').lean();
      if (!found) throw new HopeResponderError('We couldn’t find that call for help', 404, 'REQUEST_NOT_FOUND');
      if (!isAdmin && String(found.requester_id) !== String(userId)) throw new HopeResponderError('Only the person who asked can do this', 403, 'FORBIDDEN');
      throw new HopeResponderError('This call for help is already closed', 409, 'ALREADY_CLOSED');
    }
    const helpers = request.responders.filter((r) => r.status !== 'withdrawn');
    if (set.status === 'resolved') {
      for (const entry of helpers) {
        entry.status = 'completed';
        entry.completed_at = entry.completed_at || new Date();
      }
      await request.save();
    }
    this._tell(helpers.map((h) => h.volunteer_id), 'hope_responder_closed', request, null, { status: set.status });
    return (await request.populate(PEOPLE)).toObject();
  }

  /**
   * Browse open requests near a point (for responders to discover) or by city.
   * @param {Object} opts - { latitude, longitude, radius_km, category, city, page, limit }
   */
  static async browseRequests(opts = {}, viewerId = null, isStaff = false) {
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(opts.limit, 10) || 20));
    const skip = (page - 1) * limit;

    // Calls that are still running, plus any this person is helping with.
    const query = { $or: [LIVE(), { status: 'matched', responders: { $elemMatch: { volunteer_id: viewerId, status: { $ne: 'withdrawn' } } } }] };
    if (opts.category && HOPE_RESPONDER.categories.includes(opts.category)) query.category = opts.category;
    if (opts.city) query.city = new RegExp(`^${escapeRegex(opts.city)}$`, 'i');

    const coords = toCoordinates(opts);
    const radiusKm = Math.min(200, Math.max(1, Number(opts.radius_km) || HOPE_RESPONDER.default_radius_km));
    if (coords) {
      // A little wider than asked; the rounded place decides below.
      query.location = { $geoWithin: { $centerSphere: [coords, (radiusKm + 2) / 6371] } };
    }

    const found = await HopeResponderRequest.find(query).sort({ created_at: -1 }).limit(500).populate(PEOPLE).lean();
    const rank = (r) => HOPE_RESPONDER.urgency_levels.indexOf(r.urgency);
    // Distance is measured to the rounded place, so nobody can narrow down an
    // exact address by searching from different spots.
    const far = (r) => {
      const [lng, lat] = roughly(r.location).coordinates;
      return coords ? haversineKm(coords[1], coords[0], lat, lng) : 0;
    };
    const all = found
      .map((r) => ({ shown: this._shape(r, viewerId, isStaff), far: far(r) }))
      .filter((x) => !coords || x.shown.my_status || x.far <= radiusKm)
      .sort((x, y) => !!y.shown.my_status - !!x.shown.my_status || rank(y.shown) - rank(x.shown) || x.far - y.far || y.shown.created_at - x.shown.created_at)
      .map((x) => x.shown);

    return {
      requests: all.slice(skip, skip + limit),
      pagination: { page, limit, total: all.length, totalPages: Math.max(1, Math.ceil(all.length / limit)) },
    };
  }

  /**
   * Requests the caller has created.
   */
  static async listMyRequests(userId, { page = 1, limit = 20, status } = {}) {
    // Calls that ran out of time with nobody on the way.
    await HopeResponderRequest.updateMany(
      { requester_id: userId, status: { $in: ['open', 'matched'] }, expires_at: { $lt: new Date() }, responders: { $not: { $elemMatch: { status: { $ne: 'withdrawn' } } } } },
      { $set: { status: 'expired' } }
    );
    const skip = (page - 1) * limit;
    const query = { requester_id: userId };
    if (status) query.status = status;
    const [requests, total] = await Promise.all([
      HopeResponderRequest.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        // Populate accepted responders so the requester can see who's helping
        // and start an in-app conversation with them.
        .populate(PEOPLE)
        .lean(),
      HopeResponderRequest.countDocuments(query),
    ]);
    return { requests: requests.map((r) => this._shape(r, userId)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  static async getRequestById(requestId, viewerId, isStaff = false) {
    const request = await HopeResponderRequest.findById(requestId).populate(PEOPLE).lean();
    if (!request) throw new HopeResponderError('We couldn’t find that call for help', 404, 'REQUEST_NOT_FOUND');
    return this._shape(request, viewerId, isStaff);
  }
}

/** About a kilometer: enough to judge how far away it is, not to find a door. */
function roughly(location) {
  const [lng = 0, lat = 0] = location?.coordinates || [];
  return { type: 'Point', coordinates: [Math.round(lng * 100) / 100, Math.round(lat * 100) / 100] };
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = HopeResponderService;
module.exports.HopeResponderError = HopeResponderError;
