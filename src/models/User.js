/**
 * User Model
 * MongoDB schema for users collection
 */

const mongoose = require('mongoose');
const dropOldIndex = require('../utils/dropOldIndex');
const { hashPassword, verifyPassword } = require('../utils/passwordUtils');
const { forgetSessions } = require('../utils/session');

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    password_hash: {
      type: String,
      required: [true, 'Password hash is required'],
      // Don't validate minlength here - will be hashed by pre-save hook
      // Bcrypt hashes are always 60 characters after hashing
    },
    display_name: {
      type: String,
      required: [true, 'Display name is required'],
      minlength: 2,
      maxlength: 100,
    },
    first_name: {
      type: String,
      trim: true,
      maxlength: 60,
      default: null,
    },
    last_name: {
      type: String,
      trim: true,
      maxlength: 60,
      default: null,
    },
    // Unique handle (stored lowercase). Uniqueness is enforced by a PARTIAL
    // index declared below — not here — because `sparse` does not help when the
    // field is explicitly stored as null (default: null), which made every
    // null-username user collide on insert.
    username: {
      type: String,
      trim: true,
      lowercase: true,
      minlength: 3,
      maxlength: 30,
      match: [/^[a-z0-9_.]+$/, 'Username may only contain letters, numbers, underscores and dots'],
      default: null,
    },
    phone: {
      type: String,
      trim: true,
      default: null,
    },
    phone_verified: {
      type: Boolean,
      default: false,
    },
    // Transient phone verification challenge (OTP). Never returned in toJSON.
    phone_verification: {
      code_hash: { type: String, default: null },
      expires_at: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
      last_sent_at: { type: Date, default: null },
    },
    avatar_url: {
      type: String,
      default: null,
    },
    avatar_public_id: {
      type: String,
      default: null,
    },
    bio: {
      type: String,
      maxlength: 2000,
      default: '',
    },

    // ── Phase 4 — social + custom links (profile) ─────────────────────
    // `social_links` are drawn from a short known-platforms list so the UI can
    // render recognisable icons. `other_links` carry a user-supplied label
    // for anything outside that list (portfolio, shop, podcast, etc.).
    // Validation (URL shape, caps, http(s)-only) is enforced by ProfileService
    // on write — the model trusts the service to have cleaned.
    social_links: {
      type: [
        new mongoose.Schema(
          {
            platform: {
              type: String,
              enum: ['facebook', 'instagram', 'twitter', 'x', 'linkedin', 'tiktok', 'youtube', 'twitch', 'threads'],
              required: true,
            },
            url: { type: String, required: true, maxlength: 200 },
          },
          { _id: false }
        ),
      ],
      default: [],
      validate: { validator: (v) => !v || v.length <= 10, message: 'Up to 10 social links' },
    },
    other_links: {
      type: [
        new mongoose.Schema(
          {
            label: { type: String, required: true, maxlength: 40, trim: true },
            url: { type: String, required: true, maxlength: 200 },
          },
          { _id: false }
        ),
      ],
      default: [],
      validate: { validator: (v) => !v || v.length <= 5, message: 'Up to 5 other links' },
    },
    // Which platform the user shares to by default. Used by the Phase 6 promo
    // reward rules (platform must match the sharer's declared primary).
    primary_social_platform: {
      type: String,
      enum: [null, 'facebook', 'instagram', 'twitter', 'x', 'linkedin', 'tiktok', 'youtube', 'twitch', 'threads', 'other'],
      default: null,
    },

    // UI + email language preference. Stored lowercase BCP-47 primary subtag
    // (e.g. 'en', 'es'). The source of truth for valid values lives in
    // src/config/i18n.js — writes outside that list are rejected by the
    // profile route, not the model (so adding a locale doesn't require a
    // schema change).
    locale: {
      type: String,
      lowercase: true,
      trim: true,
      maxlength: 10,
      default: 'en',
    },
    role: {
      type: String,
      enum: ['user', 'creator', 'admin'],
      default: 'user',
      index: true,
    },
    // ── Granular admin RBAC (AD-03) ────────────────────────────────────
    // Only meaningful when role === 'admin'. Empty array on an admin is
    // treated as super_admin for backward compatibility. Valid keys are
    // defined in config/adminRoles.js (super_admin|moderator|finance|
    // compliance|support|analyst).
    admin_roles: {
      type: [String],
      default: [],
    },
    verified: {
      type: Boolean,
      default: false,
    },
    verification_token: {
      type: String,
      default: null,
    },
    verification_token_expires: {
      type: Date,
      default: null,
    },
    password_reset_token: {
      type: String,
      default: null,
    },
    password_reset_expires: {
      type: Date,
      default: null,
    },
    // Logins older than this are over, wherever they are (see utils/session.js)
    sessions_valid_after: {
      type: Date,
      default: null,
    },
    stripe_customer_id: {
      type: String,
      default: null,
      sparse: true,
      index: true,
    },
    location: {
      latitude: Number,
      longitude: Number,
      address: String,
      city: String,
      state: String,
      country: String,
      coordinates: {
        type: { type: String, enum: ['Point'], default: 'Point' },
        coordinates: { type: [Number], default: [0, 0] }, // [longitude, latitude]
      },
    },
    stats: {
      campaigns_created: { type: Number, default: 0 },
      donations_made: { type: Number, default: 0 },
      shares_recorded: { type: Number, default: 0 },
      total_donated: { type: Number, default: 0 }, // in cents
      total_earned: { type: Number, default: 0 }, // in cents
      referral_count: { type: Number, default: 0 },
      prayers_sent: { type: Number, default: 0 }, // RG-06/16 tap-to-pray count
    },
    // Trust-based Share-to-Earn (Phase 5): how reliably this creator settles
    // sharer payouts. Raw counters only; derived score via CreatorReliabilityService.
    creator_reliability: {
      payouts_confirmed: { type: Number, default: 0 }, // slices the creator marked paid
      payouts_received: { type: Number, default: 0 }, // slices the sharer confirmed received
      payouts_disputed: { type: Number, default: 0 }, // slices the creator disputed
      total_pay_time_hours: { type: Number, default: 0 }, // sum of (paid_at − requested_at), for averaging
      on_time_count: { type: Number, default: 0 }, // slices paid within the on-time window (7d)
      total_paid_cents: { type: Number, default: 0 }, // lifetime settled to sharers
      last_payout_at: { type: Date, default: null },
    },
    preferences: {
      email_notifications: { type: Boolean, default: true },
      marketing_emails: { type: Boolean, default: false },
      newsletter: { type: Boolean, default: false },
      // Causes the user follows (onboarding Step 3). Stable cause codes from
      // config/causes.js; powers interest-based campaign matching.
      interests: { type: [String], default: [] },
    },
    last_login: { type: Date, default: null },
    login_count: { type: Number, default: 0 },
    created_at: {
      type: Date,
      default: Date.now,
      index: true,
    },
    updated_at: {
      type: Date,
      default: Date.now,
    },
    deleted_at: {
      type: Date,
      default: null,
      index: true,
      sparse: true,
    },
    deletion_reason: {
      type: String,
      default: null,
    },
    deleted_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    // Account suspension/blocking
    // Set when an admin stops someone from sending prayers
    prayer_blocked: { type: Boolean, default: false },
    prayer_block_reason: { type: String, default: null },
    prayer_block_until: { type: Date, default: null },
    blocked: {
      type: Boolean,
      default: false,
      index: true,
    },
    blocked_at: {
      type: Date,
      default: null,
    },
    blocked_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    blocked_reason: {
      type: String,
      default: null,
    },
    block_count: {
      type: Number,
      default: 0,
    },
    // Verification/KYC tracking
    verification_status: {
      type: String,
      enum: ['unverified', 'pending', 'verified', 'rejected'],
      default: 'unverified',
    },
    verification_notes: {
      type: String,
      default: null,
    },

    // ── Trust & Verification badges (Profile Level 2) ──────────────────
    // Derived/aggregated trust state. The authoritative identity review lives
    // in the IdentityVerification collection; these flags are the fast-read
    // projection that powers profile badges.
    verification_badges: {
      email_verified: { type: Boolean, default: false },
      phone_verified: { type: Boolean, default: false },
      identity_verified: { type: Boolean, default: false },
      community_verified: { type: Boolean, default: false },
      nonprofit_verified: { type: Boolean, default: false },
    },
    // Identity verification tier once approved: null | 'basic' | 'premium'
    identity_tier: {
      type: String,
      enum: [null, 'basic', 'premium'],
      default: null,
    },
    // Composite trust score (0-100), recomputed by VerificationService.
    trust_score: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    // ── Gamification (Profile Level 3 / RG-02, RG-03) ──────────────────
    gamification: {
      xp: { type: Number, default: 0 },
      level: { type: Number, default: 1 },
      badges: [
        {
          code: { type: String, required: true },
          name: String,
          icon: String,
          category: String,
          earned_at: { type: Date, default: Date.now },
          _id: false,
        },
      ],
      last_daily_login_xp: { type: Date, default: null },

      // ── RG-04 Daily Streak Rewards ──────────────────────────────────
      streak: {
        current: { type: Number, default: 0 }, // consecutive active days
        longest: { type: Number, default: 0 },
        last_active_date: { type: Date, default: null }, // last day that counted
        milestones_reached: { type: [Number], default: [] }, // day-counts already rewarded
      },

      // ── RG-09 Viral Multiplier (cached snapshot, recomputed on share) ──
      viral: {
        tier: { type: String, default: 'Cold' },
        multiplier: { type: Number, default: 1.0 },
        conversions_7d: { type: Number, default: 0 },
        updated_at: { type: Date, default: null },
      },

      // ── RG-10 Golden Tickets ─────────────────────────────────────────
      golden_tickets_won: { type: Number, default: 0 },
      last_golden_ticket_date: { type: Date, default: null },
      golden_tickets_today: { type: Number, default: 0 },
      // Temporary share-reward multiplier from a golden ticket boost prize
      active_boost: {
        multiplier: { type: Number, default: 1.0 },
        expires_at: { type: Date, default: null },
      },

      // ── RG-14 Hope Meter (cached composite score 0-100) ──────────────
      hope_score: { type: Number, default: 0 },
    },

    // ── Creator Profile (Profile Level 4) ──────────────────────────────
    creator_profile: {
      personal_story: { type: String, maxlength: 5000, default: '' },
      why_joined: { type: String, maxlength: 2000, default: '' },
      areas_of_need: { type: [String], default: [] },
      response_rate: { type: Number, default: 0, min: 0, max: 100 }, // %
      community_rating: { type: Number, default: 0, min: 0, max: 5 },
      rating_count: { type: Number, default: 0 },
    },

    // ── Privacy controls (governs public profile / activity feed) ──────
    privacy: {
      profile_visibility: {
        type: String,
        enum: ['public', 'private'],
        default: 'public',
      },
      show_activity_feed: { type: Boolean, default: true },
      show_stats: { type: Boolean, default: true },
      show_donations: { type: Boolean, default: false },
      // Off until they choose to show it: some members need to stay hard to find
      show_location: { type: Boolean, default: false },
    },

    // ── Feature spotlights the user has dismissed ─────────────────────
    // Stable keys from FeatureSpotlight.key. Reserved: never persist raw
    // titles here; dismissals should survive copy edits to the spotlight.
    dismissed_spotlights: {
      type: [{ type: String, maxlength: 80 }],
      default: [],
    },

    // ── Veteran profile (Phase 7 / TASK-7.2) ──────────────────────────
    // Private fields (discharge_type, mos) are stripped by toJSON when the
    // viewer is not the user themselves. Set `req.selfViewUserId` on reads to
    // mark the viewer as self; absent, the response is treated as public.
    veteran_profile: {
      is_veteran: { type: Boolean, default: false },
      branch: {
        type: String,
        enum: [null, 'army', 'navy', 'marines', 'air_force', 'space_force', 'coast_guard', 'national_guard', 'reserves', 'other'],
        default: null,
      },
      service_years: {
        from: { type: Number, min: 1900, max: 2100, default: null },
        to: { type: Number, min: 1900, max: 2100, default: null },
      },
      mos: { type: String, maxlength: 50, default: null }, // PRIVATE
      discharge_type: {
        // PRIVATE
        type: String,
        enum: [null, 'honorable', 'general', 'other_than_honorable', 'bad_conduct', 'dishonorable', 'uncharacterized', 'prefer_not_to_say'],
        default: null,
      },
      interests: { type: [String], default: [] },
      looking_for: {
        type: [String],
        default: [],
        validate: {
          validator: (v) =>
            !v || v.every((x) =>
              ['friendship', 'mentorship', 'activities', 'resources', 'listening_ear', 'community'].includes(x)
            ),
          message: 'Invalid looking_for value',
        },
      },
      location: {
        city: { type: String, maxlength: 80, default: null },
        state: { type: String, maxlength: 40, default: null },
        country: { type: String, maxlength: 40, default: 'US' },
        // geo stays undefined until the user supplies coordinates — a
        // half-populated {type:'Point'} tripped the 2dsphere key extractor.
        geo: {
          type: { type: String, enum: ['Point'] },
          coordinates: { type: [Number] },
        },
      },
      verified_via: {
        // null | 'self' | 'dd214' | 'idme' | 'admin'
        type: String,
        enum: [null, 'self', 'dd214', 'idme', 'admin'],
        default: null,
      },
      verified_at: { type: Date, default: null },
      // DD-214 private asset refs (never returned by toJSON)
      dd214_url: { type: String, default: null }, // PRIVATE
      dd214_public_id: { type: String, default: null }, // PRIVATE
      consent_to_match: { type: Boolean, default: false },

      // Entitlement bookkeeping (TASK-7.11).
      free_campaign_upgrade_used: { type: Boolean, default: false },
      free_campaign_upgrade_used_at: { type: Date, default: null },
    },

    // Cached profile completion percentage (0-100) and onboarding flag.
    // Recomputed on profile mutations via recomputeProfileCompletion().
    profile_completion: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    profile_setup_completed: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Unique username — but only for documents where username is an actual string.
// A partial index (not sparse) is required so that the many users with
// `username: null` are excluded from the uniqueness constraint entirely.
userSchema.index(
  { username: 1 },
  { unique: true, partialFilterExpression: { username: { $type: 'string' } } }
);

// Geospatial index for location-based queries
userSchema.index({ 'location.coordinates': '2dsphere' }, { sparse: true });

// Veteran profile indexes (Phase 7).
userSchema.index(
  { 'veteran_profile.is_veteran': 1, 'veteran_profile.consent_to_match': 1 },
  { sparse: true }
);
userSchema.index({ 'veteran_profile.location.geo': '2dsphere' }, { sparse: true });

// Compound indexes for common queries
userSchema.index({ role: 1, created_at: -1 });
userSchema.index({ email: 1, deleted_at: 1 });
userSchema.index({ role: 1, blocked: 1 }); // For filtering unblocked admins/creators
userSchema.index({ blocked: 1, created_at: -1 }); // For blocked user lists

// Password reset token indexes for efficient lookups
userSchema.index({ password_reset_token: 1, password_reset_expires: 1 }, { sparse: true }); // For verifying reset tokens
// Never put expireAfterSeconds on this collection: MongoDB deletes the whole record,
// so an unused password reset would delete the member's account.

/**
 * Virtual: is_active
 * Returns true if user is not soft-deleted
 */
userSchema.virtual('is_active').get(function isActive() {
  return this.deleted_at === null;
});

/**
 * Pre-save hook: hash password if modified
 */
userSchema.pre('save', async function preSave(next) {
  try {
    // Only hash if password is modified
    if (!this.isModified('password_hash')) {
      return next();
    }

    // Check password length before hashing
    if (this.password_hash.length < 8) {
      const error = new Error('Password must be at least 8 characters');
      return next(error);
    }

    // Hash password
    const hashedPassword = await hashPassword(this.password_hash);
    this.password_hash = hashedPassword;

    // A new password ends every earlier login. Tokens count in whole seconds.
    if (!this.isNew) this.sessions_valid_after = new Date(Math.floor(Date.now() / 1000) * 1000);

    next();
  } catch (error) {
    next(error);
  }
});

// Open logins must notice at once when an account is closed, suspended, given
// another role or a new password.
userSchema.pre('save', function noteAccountChange(next) {
  this.$locals.sessionsChanged =
    !this.isNew && ['blocked', 'deleted_at', 'role', 'sessions_valid_after'].some((field) => this.isModified(field));
  next();
});
userSchema.post('save', function applyAccountChange(user) {
  if (user.$locals.sessionsChanged) forgetSessions(user._id);
});

/**
 * Method: compare password
 * Compares plain text password with stored hash
 * @param {string} plainPassword - Plain text password
 * @returns {Promise<boolean>} True if passwords match
 */
userSchema.methods.comparePassword = async function comparePassword(plainPassword) {
  try {
    const isMatch = await verifyPassword(plainPassword, this.password_hash);
    return isMatch;
  } catch (error) {
    throw new Error('Password comparison failed');
  }
};

/**
 * Method: toJSON
 * Excludes sensitive fields from JSON serialization
 */
userSchema.methods.toJSON = function toJSON() {
  const user = this.toObject();

  // Remove sensitive fields
  delete user.password_hash;
  delete user.verification_token;
  delete user.verification_token_expires;
  delete user.password_reset_token;
  delete user.password_reset_expires;
  delete user.sessions_valid_after;
  delete user.phone_verification;

  // Veteran profile — strip the fields that are always private, regardless of
  // viewer. The self-only reveal path uses `toSelfJSON()` below so no code
  // path can forget which viewer it is talking to.
  if (user.veteran_profile) {
    delete user.veteran_profile.mos;
    delete user.veteran_profile.discharge_type;
    delete user.veteran_profile.dd214_url;
    delete user.veteran_profile.dd214_public_id;
  }

  return user;
};

/**
 * toSelfJSON — same as toJSON but keeps the self-only veteran fields that
 * toJSON strips. The only callers are the `/api/veterans/profile` endpoint
 * that returns the caller's own profile, and admin-scoped endpoints. Public
 * code paths must keep using `toJSON()`.
 */
userSchema.methods.toSelfJSON = function toSelfJSON() {
  const user = this.toObject();
  delete user.password_hash;
  delete user.verification_token;
  delete user.verification_token_expires;
  delete user.password_reset_token;
  delete user.password_reset_expires;
  delete user.sessions_valid_after;
  delete user.phone_verification;
  // Even on self we drop the raw asset URL — it's a signed Cloudinary read
  // the controller should re-sign if the user wants to view it.
  if (user.veteran_profile) {
    delete user.veteran_profile.dd214_url;
    delete user.veteran_profile.dd214_public_id;
  }
  return user;
};

/**
 * Static: findActive
 * Finds only non-deleted users
 */
userSchema.statics.findActive = function findActive() {
  return this.find({ deleted_at: null });
};

/**
 * Static: findByEmail
 * Finds user by email (case-insensitive)
 */
userSchema.statics.findByEmail = function findByEmail(email) {
  return this.findOne({
    email: email.toLowerCase(),
    deleted_at: null,
  });
};

/**
 * Static: findByRole
 * Finds users by role
 */
userSchema.statics.findByRole = function findByRole(role, limit = 100) {
  return this.find({ role, deleted_at: null })
    .sort({ created_at: -1 })
    .limit(limit);
};

/**
 * Method: softDelete
 * Soft deletes the user (sets deleted_at timestamp)
 */
userSchema.methods.softDelete = function softDelete() {
  this.deleted_at = new Date();
  return this.save();
};

/**
 * Method: restore
 * Restores a soft-deleted user
 */
userSchema.methods.restore = function restore() {
  this.deleted_at = null;
  return this.save();
};

/**
 * Method: updateLastLogin
 * Updates last login timestamp and increments login count
 */
userSchema.methods.updateLastLogin = function updateLastLogin() {
  this.last_login = new Date();
  this.login_count += 1;
  return this.save();
};

/**
 * Method: isBlocked
 * Checks if user is currently blocked
 * @returns {boolean} True if user is blocked
 */
userSchema.methods.isBlocked = function isBlocked() {
  return this.blocked === true;
};

/**
 * Method: isVerified
 * Checks if user is verified
 * @returns {boolean} True if verified
 */
userSchema.methods.isVerified = function isVerified() {
  return this.verified === true;
};

/**
 * Method: blockUser
 * Blocks the user with reason and admin ID
 * @param {string} reason - Block reason
 * @param {ObjectId} adminId - Admin who blocked the user
 * @returns {Promise}
 */
userSchema.methods.blockUser = function blockUser(reason, adminId) {
  this.blocked = true;
  this.blocked_at = new Date();
  this.blocked_reason = reason;
  this.blocked_by = adminId;
  this.block_count = (this.block_count || 0) + 1;
  return this.save();
};

/**
 * Method: unblockUser
 * Unblocks the user
 * @returns {Promise}
 */
userSchema.methods.unblockUser = function unblockUser() {
  this.blocked = false;
  this.blocked_at = null;
  this.blocked_reason = null;
  this.blocked_by = null;
  return this.save();
};

/**
 * Virtual: full_name
 * Prefers explicit first/last name, falls back to display_name.
 */
userSchema.virtual('full_name').get(function fullName() {
  const parts = [this.first_name, this.last_name].filter(Boolean);
  return parts.length ? parts.join(' ') : this.display_name;
});

/**
 * The fields that make up the "Basic Profile Setup" checklist and their
 * relative weight toward the 0-100 completion meter. Identity verification is
 * weighted heavily because it is the trust cornerstone of the platform.
 */
const COMPLETION_WEIGHTS = [
  { key: 'first_name', weight: 10, has: (u) => !!u.first_name },
  { key: 'last_name', weight: 10, has: (u) => !!u.last_name },
  { key: 'username', weight: 10, has: (u) => !!u.username },
  { key: 'avatar', weight: 15, has: (u) => !!u.avatar_url },
  { key: 'bio', weight: 10, has: (u) => !!(u.bio && u.bio.trim().length >= 20) },
  { key: 'location', weight: 10, has: (u) => !!(u.location && u.location.city && u.location.country) },
  { key: 'email_verified', weight: 10, has: (u) => !!u.verification_badges?.email_verified },
  { key: 'phone_verified', weight: 10, has: (u) => !!u.verification_badges?.phone_verified },
  { key: 'identity_verified', weight: 15, has: (u) => !!u.verification_badges?.identity_verified },
];

/**
 * Method: recomputeProfileCompletion
 * Recalculates the cached profile_completion percentage and the
 * profile_setup_completed flag (basic setup = all non-identity items done).
 * Does NOT save — callers persist as part of their own write.
 * @returns {number} completion percentage (0-100)
 */
userSchema.methods.recomputeProfileCompletion = function recomputeProfileCompletion() {
  const total = COMPLETION_WEIGHTS.reduce((sum, f) => sum + f.weight, 0);
  const earned = COMPLETION_WEIGHTS.reduce((sum, f) => (f.has(this) ? sum + f.weight : sum), 0);
  const pct = Math.round((earned / total) * 100);

  this.profile_completion = pct;

  // "Basic setup complete" = every checklist item except identity verification.
  const basicDone = COMPLETION_WEIGHTS
    .filter((f) => f.key !== 'identity_verified')
    .every((f) => f.has(this));
  this.profile_setup_completed = basicDone;

  return pct;
};

/**
 * Method: getCompletionChecklist
 * Returns each completion item with done/weight, for UI meters & AI strength.
 */
userSchema.methods.getCompletionChecklist = function getCompletionChecklist() {
  return COMPLETION_WEIGHTS.map((f) => ({
    key: f.key,
    done: !!f.has(this),
    weight: f.weight,
  }));
};

/**
 * Static: isUsernameAvailable
 * Case-insensitive availability check, optionally excluding a user (self).
 * @param {string} username
 * @param {string} [excludeUserId]
 * @returns {Promise<boolean>}
 */
userSchema.statics.isUsernameAvailable = async function isUsernameAvailable(username, excludeUserId = null) {
  if (!username) return false;
  // Closed accounts count too: they keep their name in case they're reopened.
  const query = { username: username.toLowerCase().trim() };
  if (excludeUserId) {
    query._id = { $ne: excludeUserId };
  }
  const existing = await this.findOne(query).select('_id').lean();
  return !existing;
};

// Indexes for leaderboards (RG-05)
userSchema.index({ 'gamification.xp': -1 });
userSchema.index({ 'stats.total_donated': -1 });
userSchema.index({ 'stats.shares_recorded': -1 });
userSchema.index({ 'stats.referral_count': -1 });

const User = mongoose.model('User', userSchema);

// Remove the rule that did exactly that from databases that still have it.
dropOldIndex(User, 'password_reset_expires_1');

module.exports = User;
