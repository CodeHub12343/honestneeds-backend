const BusinessVerification = require('../models/BusinessVerification');
const { deletePaper } = require('../utils/privatePapers');
const winstonLogger = require('../utils/winstonLogger');

/** Business papers go 90 days after a decision, as owners are promised. */
class PurgeBusinessPapersJob {
  static async run(now = new Date()) {
    const due = await BusinessVerification.find({ purge_after: { $ne: null, $lte: now } }).limit(200);
    let purged = 0;
    let failed = 0;
    for (const check of due) {
      try {
        for (const paper of check.documents) if (paper.public_id) await deletePaper(paper.public_id);
        check.documents = check.documents.map((d) => ({ document_type: d.document_type, public_id: null, url: null }));
        check.tax_id = null;
        check.purge_after = null;
        await check.save();
        purged += 1;
      } catch (error) {
        failed += 1; // still due, so tomorrow's run tries again
        winstonLogger.error('Could not delete business papers', { submissionId: String(check._id), error: error.message });
      }
    }
    return { due: due.length, purged, failed };
  }
}

module.exports = PurgeBusinessPapersJob;
