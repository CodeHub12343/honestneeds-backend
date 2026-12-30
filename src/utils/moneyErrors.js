/**
 * Money problems, said plainly.
 *
 * Services throw `new Error('CODE: detail')`, sometimes wrapped more than once
 * ('VERIFY_FAILED: INVALID_STATE: …'). People should never read those codes, so
 * every donation handler answers through here.
 */
const winstonLogger = require('./winstonLogger');

const KNOWN = {
  DONATION_AMOUNT_INVALID: [400, 'Enter an amount between $1 and $10,000.'],
  CAMPAIGN_NOT_FOUND: [404, 'We couldn’t find that campaign.'],
  CAMPAIGN_NOT_ACTIVE: [409, 'This campaign isn’t taking gifts right now.'],
  CAMPAIGN_EXPIRED: [409, 'This campaign has ended, so it can’t take gifts anymore.'],
  CAMPAIGN_NOT_AVAILABLE: [409, 'This campaign isn’t taking gifts right now.'],
  CAMPAIGN_DELETED: [404, 'This campaign no longer exists.'],
  SUPPORTER_NOT_FOUND: [404, 'We couldn’t find that account.'],
  SUPPORTER_DELETED: [409, 'The person who sent this gift has closed their account.'],
  SELF_DONATION_NOT_ALLOWED: [400, 'You can’t give to your own campaign.'],
  PAYMENT_METHOD_NOT_ACCEPTED: [400, 'This campaign doesn’t take that way of paying. Choose another.'],
  DUPLICATE_KEY: [409, 'This gift was already sent. Look for it in your donations.'],
  TRANSACTION_NOT_FOUND: [404, 'We couldn’t find that gift.'],
  INVALID_TYPE: [400, 'That isn’t a gift.'],
  ALREADY_DECIDED: [409, 'This gift has already been answered. Refresh the page to see it.'],
  REFUND_PENDING: [409, 'A refund has already been asked for. The campaign’s owner still has to answer.'],
  NO_REFUND_REQUEST: [409, 'This request has already been answered. Refresh the page to see it.'],
  NOT_REFUNDABLE: [409, 'This gift can’t be given back anymore.'],
  REASON_REQUIRED: [400, 'Say why, in a few words.'],
  INVALID_DECISION: [400, 'Choose whether to agree or decline.'],
  UNAUTHORIZED: [403, 'You can’t do that with this gift.'],
};

function readMoneyError(error) {
  const text = String(error?.message || '');
  const code = text
    .split(':')
    .map((part) => part.trim())
    .find((part) => KNOWN[part]);
  // Someone sent something that isn't an id at all.
  if (!code && error?.name === 'CastError') return { status: 404, code: 'NOT_FOUND', message: 'We couldn’t find that.' };
  if (!code) return { status: 500, code: 'SOMETHING_WENT_WRONG', message: 'That didn’t work. Try again in a moment.' };
  const [status, message] = KNOWN[code];
  return { status, code, message };
}

function sendMoneyError(res, error, where) {
  const { status, code, message } = readMoneyError(error);
  if (status === 500) winstonLogger.error(`${where} failed`, { error: error?.message, stack: error?.stack });
  return res.status(status).json({ success: false, error: code, message });
}

module.exports = { readMoneyError, sendMoneyError };
