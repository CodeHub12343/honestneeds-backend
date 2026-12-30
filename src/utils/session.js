/**
 * Is this login still allowed?
 *
 * A signed token on its own can't be taken back, so every request also checks
 * that the account is open, that the token wasn't logged out, and that it was
 * issued after the last password change. Answers are kept for a few seconds so
 * a page that makes many requests doesn't ask the database each time.
 */

const crypto = require('crypto');
const { verifyToken } = require('./jwt');

const KEEP_MS = 30 * 1000;
const MAX_KEPT = 5000;
const kept = new Map(); // token hash -> { until, userId, user }
let changes = 0; // so a check that began before a change can't be kept after it

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const refuse = (message, code) => Object.assign(new Error(message), { statusCode: 401, code, sessionRefused: true });

/**
 * @param {string} token
 * @param {'access'|'refresh'} [type]
 * @returns {Promise<{decoded: object, role: string}>}
 */
async function checkSession(token, type = 'access') {
  const decoded = verifyToken(token);
  if (decoded.type !== type) throw refuse('Please log in again', 'INVALID_TOKEN_TYPE');

  const key = hashToken(token);
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return { decoded, role: hit.role };

  // Required here because the User model uses this file too.
  const User = require('../models/User');
  const TokenBlacklist = require('../models/TokenBlacklist');
  const startedAt = changes;
  const [user, ended] = await Promise.all([
    User.findById(decoded.userId).select('role blocked deleted_at sessions_valid_after').lean(),
    TokenBlacklist.exists({ token: key }),
  ]);

  if (!user || user.deleted_at) throw refuse('This account is closed', 'ACCOUNT_CLOSED');
  if (user.blocked) throw refuse('This account has been suspended', 'ACCOUNT_BLOCKED');
  if (ended || (user.sessions_valid_after && decoded.iat * 1000 < user.sessions_valid_after.getTime())) {
    throw refuse('You’ve been logged out. Please log in again', 'SESSION_ENDED');
  }

  if (startedAt === changes) {
    if (kept.size >= MAX_KEPT) kept.clear();
    kept.set(key, { until: Date.now() + KEEP_MS, userId: String(decoded.userId), role: user.role });
  }
  return { decoded, role: user.role };
}

const watchers = [];
/** Call `fn(userId)` whenever someone's logins may have ended. */
const onSessionsChanged = (fn) => watchers.push(fn);
const tellWatchers = (userId) => watchers.forEach((fn) => Promise.resolve(fn(String(userId))).catch(() => {}));

/** Forget what we know about someone, after their account changes. */
function forgetSessions(userId) {
  changes += 1;
  setImmediate(tellWatchers, userId);
  for (const [key, value] of kept) if (value.userId === String(userId)) kept.delete(key);
}

/** End one login. Safe to call twice, or with a token that is already no good. */
async function endSession(token, reason = 'logout') {
  let decoded;
  try {
    decoded = verifyToken(token);
  } catch {
    return;
  }
  const TokenBlacklist = require('../models/TokenBlacklist');
  const key = hashToken(token);
  await TokenBlacklist.updateOne(
    { token: key },
    {
      $setOnInsert: {
        token: key,
        user_id: decoded.userId,
        token_type: decoded.type === 'refresh' ? 'refresh' : 'access',
        expires_at: new Date(decoded.exp * 1000),
        reason,
        created_at: new Date(),
      },
    },
    { upsert: true }
  );
  changes += 1;
  kept.delete(key);
  tellWatchers(decoded.userId);
}

module.exports = { onSessionsChanged, checkSession, forgetSessions, endSession };
