const SponsorshipService = require('../services/SponsorshipService');
const AuditLogger = require('../services/AuditLogger');

/** Sends what the service returns, and hands anything thrown to the shared error handler. */
const reply = (work, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await work(req) });
  } catch (error) {
    next(error);
  }
};
const who = (req) => ({ user: req.user, key: req.query.key || req.body?.key });

/** Staff actions also leave a line in the activity log. */
const staff = (action, work) =>
  reply(async (req) => {
    const data = await work(req);
    await AuditLogger.record({ req, action, entityType: 'Sponsorship', entityId: req.params.id });
    return data;
  });

module.exports = {
  createSponsorship: reply((req) => SponsorshipService.start(req.body || {}, req.user), 201),
  getSponsorshipById: reply((req) => SponsorshipService.view(req.params.id, who(req))),
  onboardSponsorship: reply((req) => SponsorshipService.finish(req.params.id, req.body || {}, who(req))),
  getPublicSponsors: reply(() => SponsorshipService.wall()),
  getAdminSponsors: reply((req) => SponsorshipService.adminList(req.query)),
  adminVerifyPayment: staff('sponsorship_payment_confirmed', (req) => SponsorshipService.confirmPayment(req.params.id)),
  completeAdminTask: staff('sponsorship_task_completed', (req) => SponsorshipService.completeTask(req.params.id, req.body.taskIndex)),
  suspendSponsorship: staff('sponsorship_pause_changed', (req) => SponsorshipService.togglePause(req.params.id)),
};
