const crypto = require('crypto');

/**
 * An internet address can point to where someone lives, so we never save one.
 * We save a scrambled form instead: the same address always gives the same
 * result, which is all the fraud checks need, but it can't be turned back.
 *
 * The first part stands for the network, the second for the exact address, so
 * "many accounts from one network" can still be spotted.
 */
const HIDDEN = /^[a-f0-9]{12}\.[a-f0-9]{20}$/;
const scramble = (value, length) =>
  crypto
    .createHmac('sha256', process.env.IP_HASH_SECRET || process.env.JWT_SECRET || 'honest-need')
    .update(value)
    .digest('hex')
    .slice(0, length);

const clean = (ip) => String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
const networkOf = (ip) => (ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip.split('.').slice(0, 3).join('.'));

function hideAddress(ip) {
  if (ip === null || ip === undefined || ip === '') return ip;
  if (typeof ip !== 'string' || HIDDEN.test(ip)) return ip;
  const address = clean(ip);
  return `${scramble(`net:${networkOf(address)}`, 12)}.${scramble(`ip:${address}`, 20)}`;
}

/** Matches every saved address on the same network as this one. */
const sameNetwork = (ip) => new RegExp(`^${String(hideAddress(ip)).split('.')[0]}\\.`);

/**
 * Where a request came from. Express works this out from the one proxy we
 * trust; reading X-Forwarded-For directly would let anyone make it up.
 */
const addressOf = (req) => req?.ip || req?.socket?.remoteAddress || '';

module.exports = { hideAddress, sameNetwork, addressOf };
