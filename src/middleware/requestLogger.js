const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/winstonLogger');
const metricsCollector = require('../utils/metricsCollector');

/**
 * Gives each request an id and writes one line about it when it finishes: what
 * was asked for, how it went and how long it took. What people typed, searched
 * for or sent is never written, only the names of the fields.
 */
const requestLogger = (req, res, next) => {
  const given = req.get('X-Correlation-ID');
  req.correlationId = given && /^[\w-]{1,64}$/.test(given) ? given : uuidv4();
  res.setHeader('X-Correlation-ID', req.correlationId);

  // Routers rewrite req.path as they go, so note the full address now.
  const { method } = req;
  const path = req.originalUrl.split('?')[0];
  const startTime = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - startTime;
    const status = res.statusCode;
    const endpoint = `${method} ${path}`.toLowerCase();
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
    const asked = Object.keys(req.query || {});

    logger[level]('API Request', {
      correlationId: req.correlationId,
      method,
      path,
      status,
      duration: `${duration}ms`,
      userId: req.user?.id || 'unauthenticated',
      ip: req.ip,
      ...(asked.length && { queryFields: asked }),
    });
    metricsCollector.recordRequest(method, endpoint, status, duration);
    if (status >= 400) metricsCollector.recordError({ code: status }, endpoint, status);
  });

  next();
};

/**
 * Sanitize request headers (TASK-5.6). Returns a plain object; never mutates
 * the live request. Values of any header matching the redaction pattern are
 * replaced with ***REDACTED***, so an engineer logging `req.headers` by
 * mistake still can't leak a token.
 */
const HEADER_REDACT_PATTERN =
  /^(authorization|cookie|set-cookie|x-persona-signature|x-api-key|x-webhook-signature|.*-token|.*-secret)$/i;
function sanitizeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = HEADER_REDACT_PATTERN.test(k) ? '***REDACTED***' : v;
  }
  return out;
}
module.exports = { requestLogger, sanitizeHeaders };
