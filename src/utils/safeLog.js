/**
 * What may be written to a log. Secrets are taken out, and email addresses,
 * phone numbers and internet addresses are shortened, at any depth.
 */
const REDACTED = '***REDACTED***';
const SECRET_KEY =
  /(token|password|password_?hash|secret|authorization|cookie|signature|api_?key|otp|account_?number|routing_?number|wallet_?address|private_?key)$/i;
// These only say whether there was one, or how long it was.
const SAFE_FIELDS = new Set(['tokenExtracted', 'tokenLength', 'tokenSource', 'hasAuthHeader', 'hasCookieToken', 'hasToken']);
const ADDRESS_KEY = /^(ip|ip_?address|client_?ip|remote_?address)$/i;
const PHONE_KEY = /phone(_?number)?$/i;
const EMAIL = /([a-z0-9])[a-z0-9._%+-]*@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;

const shortenText = (text) => (text.includes('@') ? text.replace(EMAIL, '$1***@$2') : text);
const shortenAddress = (ip) => String(ip).replace(/^::ffff:/, '').replace(/\.\d+$/, '.x').replace(/^((?:[a-f0-9]*:){3}).*$/i, '$1x');

function safeValue(value, key = '', depth = 0) {
  if (value === null || value === undefined) return value;
  if (SECRET_KEY.test(key) && !SAFE_FIELDS.has(key) && typeof value !== 'boolean') return REDACTED;
  if (typeof value === 'string') {
    if (ADDRESS_KEY.test(key)) return shortenAddress(value);
    if (PHONE_KEY.test(key)) return value.replace(/\d(?=\d{2})/g, '*');
    return shortenText(value);
  }
  if (typeof value !== 'object') return value;
  if (depth > 5) return '[…]';
  if (value instanceof Error) return { name: value.name, message: shortenText(value.message || ''), code: value.code, stack: value.stack };
  if (Array.isArray(value)) return value.map((v) => safeValue(v, key, depth + 1));
  // Dates and database ids know how to write themselves
  if (typeof value.toJSON === 'function') {
    const plain = value.toJSON();
    return plain === value ? String(value) : safeValue(plain, key, depth + 1);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = safeValue(v, k, depth + 1);
  return out;
}

module.exports = { safeValue, shortenText, REDACTED };
