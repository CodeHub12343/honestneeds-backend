/**
 * The address to use in emailed links.
 *
 * Links that carry a secret must only ever lead to our own site, so the address
 * a browser suggests is used only if it is one of ours.
 */
const clean = (url) => String(url || '').trim().replace(/\/+$/, '');

module.exports = function siteUrl(suggested) {
  const home = clean(process.env.FRONTEND_URL) || 'https://www.honestneed.com';
  let origin;
  try {
    origin = new URL(suggested).origin;
  } catch {
    return home;
  }
  const ours = [home, 'https://honestneed.com', 'https://www.honestneed.com'];
  if (ours.includes(origin)) return origin;
  if (process.env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return home;
};
