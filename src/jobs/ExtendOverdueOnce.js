/**
 * Until 30 December 2026 campaigns were never closed at their end date, so many
 * live ones are past it. They get 30 more days instead of closing without warning.
 *
 * The dates are fixed, so running this at every start changes nothing after the
 * first time. It can be deleted after January 2027.
 */
const Campaign = require('../models/Campaign');
const winstonLogger = require('../utils/winstonLogger');

const ENDED_BEFORE = new Date('2026-12-31T00:00:00Z');
const NEW_END = new Date('2027-01-30T00:00:00Z');

module.exports = async function extendOverdueOnce(now = new Date()) {
  if (now >= NEW_END) return 0;
  const { modifiedCount } = await Campaign.updateMany(
    { status: 'active', is_deleted: { $ne: true }, end_date: { $lte: ENDED_BEFORE } },
    { $set: { end_date: NEW_END } }
  );
  if (modifiedCount) winstonLogger.info('Gave campaigns past their end date more time', { count: modifiedCount, until: NEW_END.toISOString() });
  return modifiedCount;
};
