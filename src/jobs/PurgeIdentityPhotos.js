const IdentityVerification = require('../models/IdentityVerification');
const { deleteFromCloudinary } = require('../utils/cloudinaryUpload');
const winstonLogger = require('../utils/winstonLogger');

const PHOTOS = ['document_front', 'document_back', 'selfie'];

/**
 * Members are told their ID photos are deleted 90 days after we've checked
 * them. The decision itself is kept; only the pictures go.
 */
class PurgeIdentityPhotosJob {
  static async run(now = new Date()) {
    const due = await IdentityVerification.find({ purge_after: { $ne: null, $lte: now }, assets_purged: { $ne: true } }).limit(200);
    let purged = 0;
    let failed = 0;
    for (const item of due) {
      try {
        for (const photo of PHOTOS) {
          const id = item[`${photo}_public_id`];
          if (id) await deleteFromCloudinary(id);
          item[`${photo}_url`] = null;
          item[`${photo}_public_id`] = null;
        }
        item.assets_purged = true;
        await item.save();
        purged += 1;
      } catch (error) {
        failed += 1; // still due, so tomorrow's run tries again
        winstonLogger.error('Could not delete ID photos', { submissionId: String(item._id), error: error.message });
      }
    }
    return { due: due.length, purged, failed };
  }
}

module.exports = PurgeIdentityPhotosJob;
