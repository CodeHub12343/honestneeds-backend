/**
 * A web address someone typed, tidied up. Empty stays empty; anything that isn't a
 * normal http(s) address (such as a javascript: link) comes back as null.
 */
module.exports = function webAddress(value, max = 500) {
  const typed = typeof value === 'string' ? value.trim() : value == null ? '' : null;
  if (typed === '') return '';
  if (typed === null || typed.length > max) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(typed) ? typed : `https://${typed}`);
    return /^https?:$/.test(url.protocol) && url.hostname.includes('.') && !url.username ? url.href : null;
  } catch {
    return null;
  }
};
