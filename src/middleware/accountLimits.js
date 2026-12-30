/**
 * Limits on repeated tries at the sign-in screens, so passwords can't be
 * guessed and nobody's inbox can be flooded.
 */
const rateLimit = require('express-rate-limit');

const MINUTE = 60 * 1000;
const email = (req) => String(req.body?.email || '').trim().toLowerCase().slice(0, 254);

const limit = ({ minutes, max, key, message, failuresOnly = false }) =>
  rateLimit({
    windowMs: minutes * MINUTE,
    max,
    skipSuccessfulRequests: failuresOnly,
    keyGenerator: key,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      const seconds = Math.max(1, Math.ceil(((req.rateLimit?.resetTime?.getTime() || Date.now()) - Date.now()) / 1000));
      const wait = Math.ceil(seconds / 60);
      res.status(429).json({
        success: false,
        error: { code: 'TOO_MANY_TRIES', message: `${message} Try again in ${wait} minute${wait === 1 ? '' : 's'}.` },
      });
    },
  });

module.exports = {
  login: [
    limit({ minutes: 15, max: 10, failuresOnly: true, key: (req) => `${req.ip} ${email(req)}`, message: 'That’s too many wrong tries.' }),
    limit({ minutes: 15, max: 60, failuresOnly: true, key: (req) => req.ip, message: 'That’s too many wrong tries.' }),
  ],
  register: limit({ minutes: 60, max: 30, key: (req) => req.ip, message: 'Too many accounts were started from here.' }),
  checkEmail: limit({ minutes: 15, max: 60, key: (req) => req.ip, message: 'That’s too many checks.' }),
  resetRequest: [
    limit({ minutes: 60, max: 5, key: (req) => email(req) || req.ip, message: 'We’ve already sent several links.' }),
    limit({ minutes: 60, max: 30, key: (req) => req.ip, message: 'That’s too many requests.' }),
  ],
  linkCheck: limit({ minutes: 15, max: 40, failuresOnly: true, key: (req) => req.ip, message: 'That’s too many tries.' }),
  // Asks for the current password, so it needs the same protection as logging in.
  password: limit({ minutes: 15, max: 10, failuresOnly: true, key: (req) => String(req.user?.id || req.ip), message: 'That’s too many wrong tries.' }),
  // Stops one account collecting everybody's bank details
  waysToPay: limit({ minutes: 60, max: 40, key: (req) => String(req.user?.id || req.ip), message: 'You’ve opened a lot of campaigns to give to.' }),
  codes: limit({ minutes: 60, max: 10, key: (req) => String(req.user?.id || req.ip), message: 'That’s too many requests.' }),
};
