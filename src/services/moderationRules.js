/** The limits staff can set under Settings, with what applies until they do. */
const PlatformSettings = require('../models/PlatformSettings');

const MODERATION_DEFAULTS = {
  campaign_report_flag_threshold: 3,
  comment_report_flag_threshold: 3,
  comment_report_hide_threshold: 5,
};

async function moderationRules() {
  const saved = (await PlatformSettings.getByKey('moderation_rules').catch(() => null))?.value || {};
  const rules = { ...MODERATION_DEFAULTS };
  for (const key of Object.keys(rules)) {
    const n = Number(saved[key]);
    if (Number.isInteger(n) && n >= 1 && n <= 100) rules[key] = n;
  }
  return rules;
}

module.exports = { moderationRules, MODERATION_DEFAULTS };
