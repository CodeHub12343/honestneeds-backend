/**
 * One failed request must never take the server down.
 *
 * Express 4 ignores the promise an async handler returns, so an error thrown
 * after an `await` became an unhandled rejection, and Node exits on those. This
 * passes such errors to the normal error handler. Load it before any router.
 */
const Layer = require('express/lib/router/layer');
const logger = require('../utils/winstonLogger');

Layer.prototype.handle_request = function handle(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next(); // an error handler, not for normal requests
  try {
    const result = fn(req, res, next);
    if (result && typeof result.catch === 'function') {
      result.catch((err) => (res.headersSent ? logger.error('Request failed after replying', { path: req.path, error: err?.message }) : next(err || new Error('Request failed'))));
    }
  } catch (err) {
    next(err);
  }
  return undefined;
};

const BAD_ID = /Cast to ObjectId failed|must be a 24 character hex string|must be a string of 12 bytes/i;

/** Is this error only a mistyped or cut-off id in a web address? */
const isBadId = (err) => !!err && ((err.name === 'CastError' && err.kind === 'ObjectId') || BAD_ID.test(err.message || ''));

/**
 * Many controllers answer 500 with the database's own words when an id is
 * malformed. That is "not found", not "our server broke": say so.
 */
function badIdIsNotFound(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    const cutOff = Object.entries(req.params || {}).some(([k, v]) => /id$/i.test(k) && !/^[a-f\d]{24}$/i.test(v));
    if (res.statusCode === 500 && cutOff) {
      res.status(404);
      return json({ success: false, error: 'NOT_FOUND', message: 'We couldn’t find that. Check the link and try again.' });
    }
    if (res.statusCode === 500 && body && [body.message, body.error, body.error?.message, body.details].some((x) => typeof x === 'string' && BAD_ID.test(x))) {
      res.status(404);
      return json({ success: false, error: 'NOT_FOUND', message: 'We couldn’t find that. Check the link and try again.' });
    }
    return json(body);
  };
  next();
}

/**
 * Many controllers send a crash's own words to the visitor. On the live site
 * those can describe our database, so people get a plain sentence instead.
 */
function hideInternals(req, res, next) {
  if (process.env.NODE_ENV !== 'production') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode !== 500) return json(body);
    const code = body?.error?.code || (/^[A-Z][A-Z0-9_]+$/.test(body?.error) ? body.error : 'SERVER_ERROR');
    const message = 'Something went wrong on our side. Please try again.';
    return json({ success: false, message, error: { code, message } });
  };
  return next();
}

/** Last resort for work that runs outside a request, such as timers and emails. */
function keepRunning() {
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { error: reason?.message || String(reason), stack: reason?.stack });
  });
}

module.exports = { badIdIsNotFound, hideInternals, isBadId, keepRunning };
