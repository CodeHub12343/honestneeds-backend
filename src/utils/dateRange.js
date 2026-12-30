/**
 * A range from two dates typed into a form. A day with no time means the whole
 * of that day, so "to 30 December" includes everything on 30 December.
 */
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function dateRange(start, end) {
  const range = {};
  const from = start ? new Date(start) : null;
  const to = end ? new Date(DAY_ONLY.test(end) ? `${end}T23:59:59.999Z` : end) : null;
  if (from && !Number.isNaN(from.getTime())) range.$gte = from;
  if (to && !Number.isNaN(to.getTime())) range.$lte = to;
  return Object.keys(range).length ? range : null;
}

module.exports = { dateRange };
