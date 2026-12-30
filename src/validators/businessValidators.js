/**
 * Business Features request validators (BU-01..BU-07).
 * Lightweight, dependency-free shape checks. Each returns
 * { valid: boolean, error?: string }. Mirrors profileValidators style.
 */

const { BUSINESS_INDUSTRIES } = require('../models/BusinessProfile');
const { BUSINESS_DOCUMENT_TYPES } = require('../models/BusinessVerification');
const { OPPORTUNITY_CATEGORIES } = require('../models/VolunteerOpportunity');
const { GIVEAWAY_TYPES } = require('../models/BusinessGiveaway');

const REVIEW_DECISIONS = ['approve', 'reject', 'needs_more_info'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

const no = (error) => ({ valid: false, error });
const OK = { valid: true };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
/** Undefined and null both mean "left out". */
const sent = (v) => v !== undefined && v !== null;
const letters = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;

const MOST_PLACES = 500;
const MOST_WINNERS = 100;
const MOST_SKILLS = 15;

/** Lengths and addresses are checked where the profile is tidied. */
function validateBusinessProfileUpdate(body = {}) {
  if (body.business_name !== undefined && !letters(body.business_name, 2, 120)) return no('Enter a business name of 2 to 120 letters');
  if (sent(body.industry) && !BUSINESS_INDUSTRIES.includes(body.industry)) return no('Choose a kind of business from the list');
  return OK;
}

/** BU-01: create business profile (only the name is needed). */
function validateBusinessProfileCreate(body = {}) {
  if (!letters(body.business_name, 2, 120)) return no('Enter a business name of 2 to 120 letters');
  return validateBusinessProfileUpdate(body);
}

/** BU-05: business verification submission. */
function validateBusinessVerification(body = {}) {
  if (!letters(body.legal_business_name, 2, 200)) return no('Enter the business’s legal name');
  for (const key of ['registration_number', 'tax_id']) {
    if (sent(body[key]) && !letters(body[key], 0, 60)) return no('Check your registration and tax numbers');
  }
  if (!Array.isArray(body.documents) || !body.documents.length) return no('Add at least one paper');
  if (body.documents.length > 10) return no('Send up to 10 papers at once');
  if (!body.documents.every((d) => d && BUSINESS_DOCUMENT_TYPES.includes(d.document_type) && isNonEmptyString(d.public_id))) {
    return no('Add your papers again. Something went wrong with the upload');
  }
  return OK;
}

/** Staff review payload. */
function validateReview(body = {}) {
  if (!REVIEW_DECISIONS.includes(body.decision)) return no('Choose what to do with these papers');
  if (body.decision === 'reject' && !letters(body.rejection_reason, 1, 1000)) return no('Say why, in up to 1,000 letters. They’ll see it');
  if (body.decision === 'needs_more_info' && !letters(body.notes, 1, 1000)) return no('Say what you need, in up to 1,000 letters');
  return OK;
}

/** BU-06: only what was sent is checked, so this also covers edits. */
function validateOpportunityUpdate(body = {}) {
  if (body.title !== undefined && !letters(body.title, 5, 200)) return no('Give the job a name of 5 to 200 letters');
  if (body.description !== undefined && !letters(body.description, 20, 5000)) return no('Say what people will do, in 20 to 5,000 letters');
  if (body.category !== undefined && !OPPORTUNITY_CATEGORIES.includes(body.category)) return no('Choose a kind of work from the list');
  if (sent(body.slots_available) && !whole(body.slots_available, 1, MOST_PLACES)) return no(`Ask for 1 to ${MOST_PLACES} people`);
  if (sent(body.skills_required) && !(Array.isArray(body.skills_required) && body.skills_required.length <= MOST_SKILLS && body.skills_required.every((x) => letters(x, 1, 60)))) {
    return no(`List up to ${MOST_SKILLS} skills, with 60 letters or fewer in each`);
  }
  for (const key of ['start_date', 'end_date']) {
    if (sent(body[key]) && Number.isNaN(Date.parse(body[key]))) return no('Check the dates');
  }
  const time = body.time_commitment || {};
  if (sent(time.hours_per_week) && !(time.hours_per_week >= 0 && time.hours_per_week <= 80)) return no('Enter up to 80 hours a week');
  if (sent(time.duration_weeks) && !(time.duration_weeks >= 0 && time.duration_weeks <= 104)) return no('Enter up to 104 weeks');
  if (sent(time.schedule_notes) && !letters(time.schedule_notes, 0, 500)) return no('Keep the days and times under 500 letters');
  const places = Object.values(body.location || {});
  if (places.some((x) => sent(x) && !letters(x, 0, 200))) return no('Check the address');
  return OK;
}

function validateOpportunityCreate(body = {}) {
  return validateOpportunityUpdate({ ...body, title: body.title ?? '', description: body.description ?? '', category: body.category ?? '' });
}

/** BU-06: volunteer applies to an opportunity. */
function validateApplication(body = {}) {
  if (sent(body.message) && !letters(body.message, 0, 2000)) return no('Keep your message under 2,000 letters');
  if (body.contact_email && !(letters(body.contact_email, 3, 254) && EMAIL.test(body.contact_email.trim()))) return no('That doesn’t look like an email address');
  if (sent(body.contact_phone) && !letters(body.contact_phone, 0, 40)) return no('Check your phone number');
  if (sent(body.relevant_skills) && !(Array.isArray(body.relevant_skills) && body.relevant_skills.length <= 20 && body.relevant_skills.every((x) => letters(x, 1, 60)))) {
    return no('List up to 20 skills, with 60 letters or fewer in each');
  }
  const answers = body.application_answers;
  if (sent(answers) && !(Array.isArray(answers) && answers.length <= 40 && answers.every((x) => x && isNonEmptyString(x.key)))) return no('Some of your answers didn’t come through. Try again');
  return OK;
}

/** BU-07: only what was sent is checked, so this also covers edits. */
function validateGiveawayUpdate(body = {}) {
  if (body.title !== undefined && !letters(body.title, 5, 200)) return no('Give the prize a name of 5 to 200 letters');
  if (body.description !== undefined && !letters(body.description, 1, 3000)) return no('Say what the prize is, in up to 3,000 letters');
  if (body.giveaway_type !== undefined && !GIVEAWAY_TYPES.includes(body.giveaway_type)) return no('Choose a kind of prize from the list');
  if (sent(body.entry_requirement) && !['none', 'donor', 'verified_user'].includes(body.entry_requirement)) return no('Choose who can enter');
  if (sent(body.winners_count) && !whole(body.winners_count, 1, MOST_WINNERS)) return no(`Choose 1 to ${MOST_WINNERS} winners`);
  if (sent(body.estimated_value_cents) && !whole(body.estimated_value_cents, 0, 100000000)) return no('Enter what the prize is worth, up to $1,000,000');
  if (body.ends_at !== undefined) {
    const end = Date.parse(body.ends_at);
    if (Number.isNaN(end)) return no('Choose when it ends');
    if (end <= Date.now()) return no('Choose an end time that hasn’t passed');
    if (end > Date.now() + 366 * 24 * 60 * 60 * 1000) return no('Choose an end within the next year');
  }
  return OK;
}

function validateGiveawayCreate(body = {}) {
  return validateGiveawayUpdate({ ...body, title: body.title ?? '', description: body.description ?? '', giveaway_type: body.giveaway_type ?? '', ends_at: body.ends_at ?? '' });
}

module.exports = {
  REVIEW_DECISIONS,
  validateBusinessProfileCreate,
  validateBusinessProfileUpdate,
  validateBusinessVerification,
  validateReview,
  validateOpportunityCreate,
  validateOpportunityUpdate,
  validateApplication,
  validateGiveawayCreate,
  validateGiveawayUpdate,
};
