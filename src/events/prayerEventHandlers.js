const winstonLogger = require('../utils/winstonLogger');
const EventBus = require('./EventBus');

/**
 * Keeps a record of what happens to prayers. Totals are counted by
 * PrayerService and notices are sent by notificationEventHandlers.
 */
const LOGGED = { 'prayer:created': 'prayer_submitted', 'prayer:approved': 'prayer_approved', 'prayer:deleted': 'prayer_deleted' };

function registerPrayerEventHandlers() {
  for (const [event, action] of Object.entries(LOGGED)) {
    EventBus.on(event, async (data) => {
      try {
        const ActivityLog = require('../models/ActivityLog');
        await ActivityLog.create({
          // Someone who left no name isn't written down here either.
          user_id: event === 'prayer:created' ? (data.actor_name ? data.supporter_id : undefined) : data.creator_id,
          action,
          resource_type: 'prayer',
          resource_id: data.prayer_id,
          campaign_id: data.campaign_id,
          metadata: { type: data.type, flagged: data.flagged },
        });
      } catch (error) {
        winstonLogger.warn(`Prayer activity not recorded: ${error.message}`, { event });
      }
    });
  }
  winstonLogger.info('✅ Prayer event handlers registered');
}

module.exports = { registerPrayerEventHandlers };
