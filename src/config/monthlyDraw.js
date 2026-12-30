/**
 * Rules of the monthly draw, in one place. The states below are a legal decision:
 * change them here, on the app's draw page and in its claim form together.
 */
const EXCLUDED_STATES = { FL: 'Florida', NY: 'New York', IL: 'Illinois' };

/** Matches what members type for those states, such as "NY", "n.y." or "new york". */
const EXCLUDED_PATTERN = /^\s*(florida|fla?\.?|new\s+york|n\.?\s*y\.?|illinois|ill?\.?)(?![a-z])/i;

/** Days a winner always has to claim, however late the draw is made. */
const CLAIM_DAYS = 14;

const isExcludedState = (state) => EXCLUDED_PATTERN.test(String(state || ''));

/** Every US routing number carries a check digit. */
const isRoutingNumber = (v) =>
  /^\d{9}$/.test(v) && [3, 7, 1, 3, 7, 1, 3, 7, 1].reduce((n, w, i) => n + w * Number(v[i]), 0) % 10 === 0;

/** Midnight in New York at the start of a day. `month` counts from 0 and may run over. */
function easternMidnight(year, month, day) {
  const at = new Date(Date.UTC(year, month, day, 5));
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(at));
  return new Date(at.getTime() - hour * 60 * 60 * 1000);
}

module.exports = { EXCLUDED_STATES, EXCLUDED_PATTERN, CLAIM_DAYS, isExcludedState, isRoutingNumber, easternMidnight };
