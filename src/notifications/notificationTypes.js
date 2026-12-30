/**
 * Notification Type Registry
 *
 * Single source of truth for every user-facing notification type. The
 * NotificationDispatcher resolves presentation (title/message/icon/color),
 * routing (action_url), default delivery channels, and the preference path
 * used to decide whether the user opted out — all from this table.
 *
 * Each entry:
 *   {
 *     category:        Logical grouping (used by the feed filters / UI).
 *     icon_emoji:      Default emoji shown in the bell/feed.
 *     color:           One of primary|success|warning|danger|info.
 *     defaultChannels: Channels attempted when the user has no explicit override.
 *     prefPath:        Dot-path into NotificationPreferences for the per-type
 *                      toggle (`{ enabled, channels }`). Null = always on
 *                      (transactional / security) but still gated by the
 *                      global `notifications_enabled` switch.
 *     title(data):     Builds the notification title from event data.
 *     message(data):   Builds the body text from event data.
 *     actionUrl(data): Builds a deep link, or null.
 *   }
 *
 * `data` is the merged payload passed to NotificationDispatcher.notify({ data }).
 * Templates must be defensive — every field is optional.
 */

const ALL = ['in_app', 'email', 'push'];
const IN_APP_ONLY = ['in_app'];
const IN_APP_PUSH = ['in_app', 'push'];

const money = (data) => {
  const cents =
    data.amount_cents != null
      ? data.amount_cents
      : data.amount != null
        ? Math.round(Number(data.amount) * 100)
        : null;
  if (cents == null || Number.isNaN(cents)) return null;
  return `$${(cents / 100).toFixed(2)}`;
};

/** A date as people in the US write it, such as "January 15". */
const dayOf = (at) =>
  at ? new Date(at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/New_York' }) : '';

const campaignName = (data) =>
  data.campaign_title || data.campaignTitle || data.title || 'your campaign';

const actor = (data) =>
  data.supporter_name || data.actor_name || data.donor_name || data.sender_name || 'Someone';

const campaignUrl = (data) =>
  data.campaign_id ? `/campaigns/${data.campaign_id}` : null;

/** @type {Record<string, object>} */
const REGISTRY = {
  // ── Prayer support ──────────────────────────────────────────────────────
  someone_prayed: {
    category: 'prayer',
    icon_emoji: '🙏',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'prayer_notifications.someone_prayed',
    title: () => 'Someone prayed for you',
    message: (d) => `${actor(d)} prayed for ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  new_text_prayer: {
    category: 'prayer',
    icon_emoji: '🙏',
    color: 'info',
    defaultChannels: ALL,
    prefPath: 'prayer_notifications.new_text_prayer',
    title: () => 'New prayer received',
    message: (d) => `${actor(d)} left a prayer for ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  new_voice_prayer: {
    category: 'prayer',
    icon_emoji: '🎙️',
    color: 'info',
    defaultChannels: ALL,
    prefPath: 'prayer_notifications.new_voice_prayer',
    title: () => 'New voice prayer received',
    message: (d) => `${actor(d)} recorded a voice prayer for ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  new_video_prayer: {
    category: 'prayer',
    icon_emoji: '🎥',
    color: 'info',
    defaultChannels: ALL,
    prefPath: 'prayer_notifications.new_video_prayer',
    title: () => 'New video prayer received',
    message: (d) => `${actor(d)} recorded a video prayer for ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  prayer_approved: {
    category: 'prayer',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'prayer_notifications.prayer_approved',
    title: () => 'Your prayer is on the page',
    message: (d) => `Your prayer for ${campaignName(d)} is now visible.`,
    actionUrl: campaignUrl,
  },
  prayer_rejected: {
    category: 'prayer',
    icon_emoji: '⚠️',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: 'prayer_notifications.prayer_rejected',
    title: () => 'Your prayer won’t be shown',
    message: (d) => (d.reason ? `The organizer of ${campaignName(d)} said: ${d.reason}` : `The organizer of ${campaignName(d)} chose not to show it.`),
    actionUrl: campaignUrl,
  },
  prayer_flagged: {
    category: 'prayer',
    icon_emoji: '🚩',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: 'prayer_notifications.prayer_flagged',
    title: () => 'A prayer needs you to look at it',
    message: (d) => `Several people reported a prayer on ${campaignName(d)}. It’s hidden until you decide.`,
    actionUrl: () => '/moderation/prayers',
  },
  prayer_milestone: {
    category: 'prayer',
    icon_emoji: '🎉',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'prayer_notifications.prayer_milestone',
    title: () => 'Prayer milestone reached',
    message: (d) =>
      `${campaignName(d)} reached its goal of ${d.milestone} prayers.`,
    actionUrl: campaignUrl,
  },

  // ── Campaign lifecycle ──────────────────────────────────────────────────
  campaign_activated: {
    category: 'campaigns',
    icon_emoji: '🚀',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.campaign_activated',
    title: () => 'Your campaign is live',
    message: (d) => `${campaignName(d)} is now live and accepting support.`,
    actionUrl: campaignUrl,
  },
  campaign_ended: {
    category: 'campaigns',
    icon_emoji: '🏁',
    color: 'info',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.campaign_ended',
    title: () => 'Your campaign has ended',
    message: (d) => {
      const raised = money({ amount_cents: d.total_raised_cents, amount: d.totalRaised });
      return raised
        ? `${campaignName(d)} has ended, raising ${raised}. Thank you!`
        : `${campaignName(d)} has ended. Thank you!`;
    },
    actionUrl: campaignUrl,
  },
  campaign_paused: {
    category: 'campaigns',
    icon_emoji: '⏸️',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.campaign_activated',
    title: () => 'Your campaign was paused',
    message: (d) => `${campaignName(d)} has been paused.`,
    actionUrl: campaignUrl,
  },
  goal_reached: {
    category: 'campaigns',
    icon_emoji: '🎯',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.goal_reached',
    title: () => 'You reached your goal',
    message: (d) => `${campaignName(d)} reached its fundraising goal.`,
    actionUrl: campaignUrl,
  },
  milestone_reached: {
    category: 'campaigns',
    icon_emoji: '📈',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'campaign_notifications.goal_reached',
    title: () => 'Milestone reached',
    message: (d) =>
      `${campaignName(d)} reached ${d.milestone || d.milestonePercentage || ''}% of its goal.`,
    actionUrl: campaignUrl,
  },

  // ── Donations ───────────────────────────────────────────────────────────
  donation_received: {
    category: 'donations',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.donation_received',
    title: () => 'A gift now counts toward your total',
    message: (d) => {
      const amt = money(d);
      return `We confirmed ${amt || 'a gift'} from ${actor(d)} to ${campaignName(d)}.`;
    },
    actionUrl: campaignUrl,
  },
  donation_to_confirm: {
    category: 'donations',
    icon_emoji: '⏳',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.donation_received',
    title: () => 'A gift is waiting for you to confirm',
    message: (d) =>
      `Someone says they sent ${money(d) || 'a gift'} to ${campaignName(d)}. Check it arrived, then confirm it so it counts.`,
    actionUrl: () => '/dashboard',
  },
  donation_rejected: {
    category: 'donations',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your gift wasn’t confirmed',
    message: (d) =>
      `The owner of ${campaignName(d)} says your ${money(d) || ''} gift didn’t arrive.${d.reason ? ` They said: “${d.reason}”` : ''}`.replace('  ', ' '),
    actionUrl: () => '/donations',
  },
  refund_requested: {
    category: 'donations',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Someone asked for their gift back',
    message: (d) => `Someone would like their ${money(d) || ''} gift to ${campaignName(d)} back.${d.reason ? ` They said: “${d.reason}”` : ''}`.replace('  ', ' '),
    actionUrl: () => '/dashboard',
  },
  refund_approved: {
    category: 'donations',
    color: 'info',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your gift is being given back',
    message: (d) =>
      `The owner of ${campaignName(d)} is giving back your ${money(d) || ''} gift. They send it to you directly, the way you sent it.${d.reason ? ` They said: “${d.reason}”` : ''}`.replace('  ', ' '),
    actionUrl: () => '/donations',
  },
  refund_declined: {
    category: 'donations',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your refund request was declined',
    message: (d) =>
      `The owner of ${campaignName(d)} declined to give back your ${money(d) || ''} gift.${d.reason ? ` They said: “${d.reason}”` : ''}`.replace('  ', ' '),
    actionUrl: () => '/donations',
  },
  donation_made: {
    category: 'donations',
    color: 'info',
    defaultChannels: ['in_app', 'email'],
    prefPath: null, // transactional receipt
    title: () => 'Your gift arrived',
    message: (d) => {
      const amt = money(d);
      return `Your ${amt ? `${amt} ` : ''}gift to ${campaignName(d)} was received. Thank you.`;
    },
    actionUrl: campaignUrl,
  },

  // ── Sponsorships ────────────────────────────────────────────────────────
  sponsorship_received: {
    category: 'donations',
    icon_emoji: '🤝',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.donation_received',
    title: () => 'New sponsorship',
    message: (d) => {
      const amt = money(d);
      return amt
        ? `${actor(d)} sponsored ${campaignName(d)} for ${amt}.`
        : `${actor(d)} sponsored ${campaignName(d)}.`;
    },
    actionUrl: campaignUrl,
  },
  sponsorship_paid: {
    category: 'donations',
    icon_emoji: '🤝',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Thank you for sponsoring',
    message: (d) => `We have your ${money(d) || ''} sponsorship. Tell us what to put on your plaque.`.replace('  ', ' '),
    actionUrl: (d) => (d.sponsorship_id ? `/sponsorships/onboard/${d.sponsorship_id}` : '/sponsorships'),
  },
  sponsorship_approved: {
    category: 'donations',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Sponsorship approved',
    message: (d) => `Your sponsorship of ${campaignName(d)} was approved.`,
    actionUrl: campaignUrl,
  },

  // ── Community posts and videos ──────────────────────────────────────────
  post_comment_received: {
    category: 'community',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'New comment on your post',
    message: (d) => `${actor(d)} wrote: “${d.preview || ''}”`,
    actionUrl: () => '/community',
  },
  video_published: {
    category: 'community',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your video is live',
    message: (d) => `We checked “${d.video_title || 'your video'}”, and people can now watch it.`,
    actionUrl: (d) => (d.video_id ? `/videos/${d.video_id}` : '/videos'),
  },
  video_rejected: {
    category: 'community',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'We couldn’t publish your video',
    message: (d) => `“${d.video_title || 'Your video'}” wasn’t published.${d.reason ? ` The reason: ${d.reason}` : ''}`,
    actionUrl: (d) => (d.video_id ? `/videos/${d.video_id}` : '/videos'),
  },

  // ── Volunteer ───────────────────────────────────────────────────────────
  volunteer_hours_verified: {
    category: 'volunteer',
    icon_emoji: '⏱️',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Your hours were approved',
    message: (d) =>
      `${d.hours ? `${d.hours} ${Number(d.hours) === 1 ? 'hour' : 'hours'}` : 'Your time'}${d.campaign_title ? ` for ${d.campaign_title}` : ''} now ${Number(d.hours) === 1 ? 'counts' : 'count'} toward your level.`,
    actionUrl: () => '/volunteers/hours',
  },
  volunteer_hours_rejected: {
    category: 'volunteer',
    color: 'warning',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Your hours were turned down',
    message: (d) =>
      `The time you added${d.campaign_title ? ` for ${d.campaign_title}` : ''} wasn’t approved.${d.reason ? ` They said: “${d.reason}”` : ''}`,
    actionUrl: () => '/volunteers/hours',
  },
  volunteer_hours_submitted: {
    category: 'volunteer',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Volunteer hours to approve',
    message: (d) =>
      `${actor(d)} says they gave ${d.hours} ${Number(d.hours) === 1 ? 'hour' : 'hours'} to ${campaignName(d)}. Check it and approve it.`,
    actionUrl: (d) =>
      d.opportunity_id
        ? `/volunteers/verify?opportunity_id=${d.opportunity_id}`
        : d.campaign_id
          ? `/volunteers/verify?campaign_id=${d.campaign_id}`
          : '/volunteers/verify',
  },
  volunteer_reference_requested: {
    category: 'volunteer',
    color: 'info',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Someone asked you for a reference',
    message: (d) => `${actor(d)} helped you, and would like you to write a letter about it.`,
    actionUrl: () => '/volunteers/references',
  },
  volunteer_reference_issued: {
    category: 'volunteer',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your reference is ready',
    message: (d) => `${actor(d)} wrote you a reference letter.`,
    actionUrl: () => '/volunteers/references',
  },
  volunteer_reference_declined: {
    category: 'volunteer',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'Your reference request was declined',
    message: (d) => `${actor(d)} can’t write you a letter right now.${d.reason ? ` They said: “${d.reason}”` : ''}`,
    actionUrl: () => '/volunteers/references',
  },
  volunteer_offer_accepted: {
    category: 'volunteer',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your offer of help was accepted',
    message: (d) => `${campaignName(d)} would like your help with “${d.offer_title || 'your offer'}”.`,
    actionUrl: campaignUrl,
  },
  volunteer_offer_declined: {
    category: 'volunteer',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'Your offer of help was declined',
    message: (d) => `${campaignName(d)} doesn’t need this right now.${d.reason ? ` They said: “${d.reason}”` : ''}`,
    actionUrl: campaignUrl,
  },
  volunteer_offer_completed: {
    category: 'volunteer',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'An offer of help is finished',
    message: (d) => `“${d.offer_title || 'Help'}” for ${campaignName(d)} is marked as done.`,
    actionUrl: campaignUrl,
  },
  volunteer_badge_earned: {
    category: 'volunteer',
    icon_emoji: '🏅',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'You earned a volunteer badge',
    message: (d) => `You earned the "${d.badge_name || 'Volunteer'}" badge.`,
    actionUrl: () => '/volunteers',
  },
  volunteer_request: {
    category: 'volunteer',
    icon_emoji: '🙋',
    color: 'info',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Someone offered to help',
    message: (d) => `${actor(d)} offered to help with ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },

  // ── Volunteer assignments (employer invite → accept/decline/complete) ────
  volunteer_assignment_invited: {
    category: 'volunteer',
    icon_emoji: '📩',
    color: 'info',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'You’re invited to help',
    message: (d) =>
      `${actor(d)} invited you to help with "${d.role_title || 'an assignment'}" on ${campaignName(d)}.`,
    actionUrl: () => '/volunteers/invites',
  },
  volunteer_assignment_accepted: {
    category: 'volunteer',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Invitation accepted',
    message: (d) =>
      `${actor(d)} accepted your invitation to help with "${d.role_title || 'an assignment'}" on ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  volunteer_assignment_declined: {
    category: 'volunteer',
    icon_emoji: '🚫',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'Invitation declined',
    message: (d) =>
      `${actor(d)} declined your invitation for "${d.role_title || 'an assignment'}"${d.reason ? `: ${d.reason}` : '.'}`,
    actionUrl: campaignUrl,
  },
  volunteer_assignment_completed: {
    category: 'volunteer',
    icon_emoji: '🎉',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'A volunteer finished a job',
    message: (d) =>
      `${actor(d)} completed "${d.role_title || 'an assignment'}"${d.hours ? ` in ${d.hours} ${Number(d.hours) === 1 ? 'hour' : 'hours'}` : ''} for ${campaignName(d)}. Approve the time and leave a review.`,
    actionUrl: (d) => (d.campaign_id ? `/volunteers/verify?campaign_id=${d.campaign_id}` : '/volunteers/sent'),
  },
  volunteer_assignment_reviewed: {
    category: 'volunteer',
    icon_emoji: '⭐',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'You received a review',
    message: (d) =>
      `Your work on "${d.role_title || 'an assignment'}" was rated ${d.rating || ''}/5.`,
    actionUrl: () => '/volunteers/invites',
  },

  // ── Hope Responder ("Need Now") ─────────────────────────────────────────
  hope_responder_call: {
    category: 'volunteer',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: (d) => (d.urgency === 'critical' ? 'Someone near you needs help right now' : 'Someone near you needs help'),
    message: (d) => `“${d.request_title || 'A call for help'}”${d.city ? ` in ${d.city}` : ''}. Can you go?`,
    actionUrl: () => '/hope-responders',
  },
  hope_responder_withdrew: {
    category: 'volunteer',
    color: 'warning',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'A responder can’t come',
    message: (d) => `${actor(d)} pulled out of “${d.request_title || 'your request'}”. We’re still showing it to other people nearby.`,
    actionUrl: () => '/hope-responders',
  },
  hope_responder_closed: {
    category: 'volunteer',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: (d) => (d.status === 'resolved' ? 'They got the help they needed' : 'A call for help was cancelled'),
    message: (d) =>
      d.status === 'resolved'
        ? `“${d.request_title || 'The call'}” is sorted. Thank you for answering.`
        : `“${d.request_title || 'The call'}” was cancelled, so you don’t need to go.`,
    actionUrl: () => '/hope-responders',
  },
  hope_responder_accepted: {
    category: 'volunteer',
    icon_emoji: '🤝',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Someone is coming to help',
    message: (d) => `${actor(d)} accepted your "${d.request_title || 'Need Now'}" request and can help.`,
    actionUrl: () => '/hope-responders',
  },
  hope_responder_on_the_way: {
    category: 'volunteer',
    icon_emoji: '🚗',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Your responder is on the way',
    message: (d) => `${actor(d)} is on the way for "${d.request_title || 'your request'}".`,
    actionUrl: () => '/hope-responders',
  },
  hope_responder_arrived: {
    category: 'volunteer',
    icon_emoji: '📍',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Your responder has arrived',
    message: (d) => `${actor(d)} has arrived for "${d.request_title || 'your request'}".`,
    actionUrl: () => '/hope-responders',
  },

  // ── Business volunteer opportunities (BU-06) ────────────────────────────
  opportunity_application_received: {
    category: 'business',
    icon_emoji: '📥',
    color: 'info',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'New volunteer application',
    message: (d) =>
      `${actor(d)} applied to "${d.opportunity_title || 'your opportunity'}".`,
    actionUrl: (d) =>
      d.opportunity_id ? `/business/opportunities/${d.opportunity_id}/applications` : '/business/dashboard',
  },
  opportunity_application_accepted: {
    category: 'business',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your application was accepted',
    message: (d) =>
      `${d.business_name || 'A business'} accepted your application for "${d.opportunity_title || 'an opportunity'}".`,
    actionUrl: (d) =>
      d.opportunity_id ? `/opportunities/${d.opportunity_id}` : '/opportunities',
  },
  opportunity_application_rejected: {
    category: 'business',
    icon_emoji: '🚫',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Application update',
    message: (d) =>
      `Your application for "${d.opportunity_title || 'an opportunity'}" was not accepted${d.reason ? `: ${d.reason}` : '.'}`,
    actionUrl: (d) =>
      d.opportunity_id ? `/opportunities/${d.opportunity_id}` : '/opportunities',
  },
  opportunity_application_completed: {
    category: 'business',
    icon_emoji: '🎉',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Opportunity completed',
    message: (d) =>
      `Your work on "${d.opportunity_title || 'an opportunity'}" was marked as done${d.hours ? `, with ${d.hours} ${Number(d.hours) === 1 ? 'hour' : 'hours'} of your time` : ''}. Thank you.`,
    actionUrl: (d) =>
      d.opportunity_id ? `/opportunities/${d.opportunity_id}` : '/opportunities',
  },
  opportunity_application_withdrawn: {
    category: 'business',
    icon_emoji: '↩️',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'Applicant withdrew',
    message: (d) =>
      `${actor(d)} withdrew their application for "${d.opportunity_title || 'your opportunity'}".`,
    actionUrl: (d) =>
      d.opportunity_id ? `/business/opportunities/${d.opportunity_id}/applications` : '/business/dashboard',
  },

  business_verified: {
    category: 'business',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your business is verified',
    message: (d) => `We’ve checked your papers. A verified mark now shows on ${d.business_name || 'your business page'}.`,
    actionUrl: () => '/business/dashboard',
  },
  business_papers_needed: {
    category: 'business',
    icon_emoji: '📄',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'We need a little more about your business',
    message: (d) => d.reason || 'Please send us one more paper.',
    actionUrl: () => '/business/dashboard?tab=verify',
  },
  business_not_verified: {
    category: 'business',
    icon_emoji: '📄',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'We couldn’t verify your business',
    message: (d) => `${d.reason ? `${d.reason.replace(/[.\s]+$/, '')}. ` : ''}You can send your papers again.`,
    actionUrl: () => '/business/dashboard?tab=verify',
  },
  business_suspended: {
    category: 'business',
    icon_emoji: '🚫',
    color: 'danger',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your business page is switched off',
    message: (d) => d.reason || 'Our team has switched it off. Ask us if you’d like to know why.',
    actionUrl: () => '/business/dashboard',
  },
  business_restored: {
    category: 'business',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Your business page is back',
    message: (d) => `${d.business_name || 'Your business'} is no longer switched off.`,
    actionUrl: () => '/business/dashboard',
  },

  // ── Business giveaways (BU-07) ──────────────────────────────────────────
  giveaway_entry_received: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'info',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'People are entering your giveaway',
    message: (d) => `${Number(d.entries) > 1 ? `${d.entries} people have` : 'Someone has'} entered “${d.giveaway_title || 'your giveaway'}”.`,
    actionUrl: (d) => (d.giveaway_id ? `/business/giveaways/${d.giveaway_id}/winners` : '/business/dashboard?tab=giveaways'),
  },
  giveaway_cancelled: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'warning',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'A giveaway you entered was called off',
    message: (d) => `${d.business_name || 'The business'} cancelled “${d.giveaway_title || 'a giveaway'}”, so nobody won.`,
    actionUrl: () => '/giveaways',
  },
  giveaway_won: {
    category: 'business',
    icon_emoji: '🎁',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'You won a giveaway',
    message: (d) =>
      `You won "${d.giveaway_title || 'a giveaway'}"${d.business_name ? ` from ${d.business_name}` : ''}. Claim it${d.claim_by ? ` by ${dayOf(d.claim_by)}` : ''}.`,
    actionUrl: () => '/giveaways/wins',
  },
  giveaway_claimed: {
    category: 'business',
    icon_emoji: '📦',
    color: 'info',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'A winner claimed their prize',
    message: (d) =>
      `${actor(d)} claimed their prize for "${d.giveaway_title || 'your giveaway'}". Time to fulfil it.`,
    actionUrl: (d) =>
      d.giveaway_id ? `/business/giveaways/${d.giveaway_id}/winners` : '/business/dashboard',
  },
  giveaway_fulfilled: {
    category: 'business',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: (d) => (d.fulfilment_state === 'shipped' ? 'Your prize is on its way' : 'News about your prize'),
    message: (d) =>
      `${d.business_name || 'The business'} ${{ shipped: 'has sent', redeemed: 'says you’ve used' }[d.fulfilment_state] || 'says you now have'} your prize, “${d.giveaway_title || 'a giveaway'}”.${d.tracking_reference ? ` ${d.fulfilment_state === 'shipped' ? 'Tracking number' : 'Code'}: ${d.tracking_reference}` : ''}`,
    actionUrl: () => '/giveaways/wins',
  },

  // ── Comments / social ───────────────────────────────────────────────────
  comment_received: {
    category: 'campaigns',
    icon_emoji: '💬',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'New comment',
    message: (d) => `${actor(d)} commented on ${campaignName(d)}.`,
    actionUrl: campaignUrl,
  },
  comment_reply: {
    category: 'campaigns',
    icon_emoji: '↩️',
    color: 'info',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'New reply',
    message: (d) => `${actor(d)} replied to your comment.`,
    actionUrl: campaignUrl,
  },

  // ── Share-to-earn ───────────────────────────────────────────────────────
  share_reward_owed: {
    category: 'shares',
    icon_emoji: '💸',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'You earned a share reward',
    message: (d) => {
      const amt = money(d);
      return amt
        ? `You earned ${amt} for sharing ${campaignName(d)}.`
        : `You earned a reward for sharing ${campaignName(d)}.`;
    },
    actionUrl: () => '/wallet',
  },
  share_reward_approved: {
    category: 'shares',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Share reward approved',
    message: (d) => {
      const amt = money(d);
      return amt ? `Your share reward of ${amt} was approved.` : 'Your share reward was approved.';
    },
    actionUrl: () => '/rewards',
  },
  share_reward_withdrawn: {
    category: 'shares',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'A sharing reward was taken back',
    message: (d) =>
      `The gift behind your ${money(d) || ''} reward for ${campaignName(d)} was returned, so the reward was taken back too.`.replace('  ', ' '),
    actionUrl: () => '/wallet',
  },
  share_reward_rejected: {
    category: 'shares',
    icon_emoji: '⚠️',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Share reward not approved',
    message: (d) => d.reason || 'Your share reward could not be approved.',
    actionUrl: () => '/rewards',
  },

  // ── Payouts ─────────────────────────────────────────────────────────────
  payout_requested: {
    category: 'payouts',
    icon_emoji: '📤',
    color: 'info',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Payout requested',
    message: (d) => {
      const amt = money(d);
      return amt ? `Your payout request for ${amt} was received.` : 'Your payout request was received.';
    },
    actionUrl: () => '/wallet',
  },
  payout_sent: {
    category: 'payouts',
    icon_emoji: '💵',
    color: 'success',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Payout sent',
    message: (d) => {
      const amt = money(d);
      return amt ? `A payout of ${amt} is on its way to you.` : 'Your payout has been sent.';
    },
    actionUrl: () => '/wallet',
  },
  payout_received: {
    category: 'payouts',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ['in_app'],
    prefPath: null,
    title: () => 'Payout confirmed received',
    message: (d) => {
      const amt = money(d);
      return amt ? `A sharer confirmed receiving their ${amt} payment.` : 'A payout was confirmed as received.';
    },
    actionUrl: () => '/wallet',
  },
  payout_reminder: {
    category: 'payouts',
    icon_emoji: '⏰',
    color: 'warning',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Payout reminder',
    message: (d) => d.message || 'You have a pending payout that needs your attention.',
    actionUrl: () => '/wallet',
  },
  payout_cancelled: {
    category: 'payouts',
    icon_emoji: '❌',
    color: 'danger',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Payout cancelled',
    message: (d) => d.reason || 'A payout was cancelled.',
    actionUrl: () => '/wallet',
  },
  payout_disputed: {
    category: 'payouts',
    icon_emoji: '⚖️',
    color: 'danger',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: () => 'Payout disputed',
    message: (d) => d.reason || 'A payout has been disputed and is under review.',
    actionUrl: () => '/wallet',
  },

  // ── Referrals ───────────────────────────────────────────────────────────
  referral_converted: {
    category: 'shares',
    icon_emoji: '🔗',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Your referral converted',
    message: (d) => `Someone you referred took action on ${campaignName(d)}.`,
    actionUrl: () => '/rewards',
  },

  // ── Gamification highlights ─────────────────────────────────────────────
  badge_earned: {
    category: 'gamification',
    icon_emoji: '🏆',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'New badge unlocked',
    message: (d) => `You unlocked the "${d.badge_name || 'new'}" badge!`,
    actionUrl: () => '/rewards',
  },
  level_up: {
    category: 'gamification',
    icon_emoji: '⬆️',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'You reached a new level',
    message: (d) => (d.level ? `You’re now level ${d.level}.` : 'You moved up a level.'),
    actionUrl: () => '/rewards',
  },
  streak_milestone: {
    category: 'gamification',
    icon_emoji: '🔥',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: null,
    title: () => 'Streak milestone',
    message: (d) => `You're on a ${d.streak || ''}-day streak.`,
    actionUrl: () => '/rewards',
  },
  leaderboard_rank: {
    category: 'gamification',
    icon_emoji: '🥇',
    color: 'success',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: () => 'Leaderboard update',
    message: (d) => `You're now ranked #${d.rank || ''} on the leaderboard.`,
    actionUrl: () => '/rewards',
  },

  // ── Free → Share Campaign upgrades ──────────────────────────────────────
  campaign_upgraded: {
    category: 'campaigns',
    icon_emoji: '🚀',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'Your campaign is now a Share Campaign',
    message: (d) => {
      if (d.initiator_type === 'admin') {
        // An admin upgrade leaves paid sharing OFF and does not require the
        // owner to have a payout method — so the notification has to name that
        // next step explicitly, or the creator has no idea why nothing is
        // paying out.
        return d.payout_ready
          ? `The Honest Need team upgraded ${campaignName(d)} to a Share Campaign. Review the reward settings to start paid sharing.`
          : `The Honest Need team upgraded ${campaignName(d)} to a Share Campaign. Add a payout method, then set your reward amount to start rewarding people who share it.`;
      }
      if (d.initiator_type === 'sponsor') {
        return `${actor(d)}'s upgrade request for ${campaignName(d)} is now live — supporters can earn rewards for sharing it.`;
      }
      return `${campaignName(d)} was upgraded to a Share Campaign. Supporters can now earn rewards for sharing it.`;
    },
    actionUrl: campaignUrl,
  },
  upgrade_request_received: {
    category: 'campaigns',
    color: 'info',
    defaultChannels: IN_APP_ONLY,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'A campaign is asking for an upgrade',
    message: (d) => `“${d.campaign_title || 'A campaign'}” would like people to earn a reward for sharing it.`,
    actionUrl: () => '/upgrade-requests',
  },
  upgrade_request_fulfilled: {
    category: 'campaigns',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'Someone upgraded your campaign',
    message: (d) => `“${d.campaign_title || 'Your campaign'}” can now reward people for sharing it.`,
    actionUrl: campaignUrl,
  },
  upgrade_pool_granted: {
    category: 'campaigns',
    color: 'success',
    defaultChannels: ALL,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'The community pool upgraded your campaign',
    message: (d) => `“${d.campaign_title || 'Your campaign'}” can now reward people for sharing it.`,
    actionUrl: campaignUrl,
  },
  campaign_upgrade_requested: {
    // Actionable: the owner must approve or decline, so this is never opt-out.
    category: 'campaigns',
    icon_emoji: '🤝',
    color: 'primary',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Someone wants to boost your campaign',
    message: (d) =>
      `${actor(d)} would like to turn ${campaignName(d)} into a Share Campaign. Your approval is needed.`,
    // Deep-link to the owner-inbox tab where the approve/decline controls live.
    actionUrl: () => '/upgrade-requests?tab=proposals',
  },
  campaign_upgrade_approved: {
    category: 'campaigns',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'Your upgrade request was accepted',
    message: (d) => `${campaignName(d)} is now a Share Campaign, thanks to you.`,
    actionUrl: campaignUrl,
  },
  campaign_upgrade_rejected: {
    category: 'campaigns',
    icon_emoji: '↩️',
    color: 'info',
    defaultChannels: IN_APP_ONLY,
    prefPath: 'campaign_notifications.upgrades',
    title: () => 'Your upgrade request was declined',
    message: (d) =>
      d.reason
        ? `The owner of ${campaignName(d)} declined the upgrade: ${d.reason}`
        : `The owner of ${campaignName(d)} declined the upgrade request.`,
    actionUrl: campaignUrl,
  },
  share_campaign_payout_method_invalid: {
    // Transactional: sharers are accruing rewards this creator currently
    // cannot pay. Always deliver.
    category: 'payouts',
    icon_emoji: '⚠️',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Action needed: payout method problem',
    message: (d) =>
      `Paid sharing on ${campaignName(d)} has been paused because your payout method is no longer usable. Update it to resume.`,
    actionUrl: () => '/settings',
  },

  // ── Community (peer) boosts ─────────────────────────────────────────────
  campaign_boosted: {
    category: 'campaigns',
    icon_emoji: '⚡',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'campaign_notifications.boosts',
    title: () => 'Your campaign got a boost',
    message: (d) => `${actor(d)} boosted ${campaignName(d)} to help more people see it.`,
    actionUrl: campaignUrl,
  },
  campaign_boost_milestone: {
    category: 'campaigns',
    icon_emoji: '🔥',
    color: 'success',
    defaultChannels: IN_APP_PUSH,
    prefPath: 'campaign_notifications.boosts',
    title: (d) => `${d.boost_count || ''} people have boosted your campaign`,
    message: (d) =>
      `${campaignName(d)} has now been boosted ${d.boost_count || 'many'} times by the community.`,
    actionUrl: campaignUrl,
  },

  // ── Messaging ───────────────────────────────────────────────────────────
  new_message: {
    category: 'messages',
    icon_emoji: '💬',
    color: 'info',
    defaultChannels: ALL,
    prefPath: null,
    title: (d) => `New message from ${actor(d)}`,
    message: (d) => d.preview || d.body || 'You have a new message.',
    // The messaging center opens a conversation via the `?c=` query param,
    // not a path segment (see app/(creator)/messages + MessagingCenter).
    actionUrl: (d) =>
      d.conversation_id ? `/messages?c=${d.conversation_id}` : '/messages',
  },

  // ── System / admin ──────────────────────────────────────────────────────
  identity_approved: {
    category: 'system',
    icon_emoji: '✅',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your ID is confirmed',
    message: () => 'People can now see that we’ve checked who you are.',
    actionUrl: () => '/profile?tab=verification',
  },
  identity_rejected: {
    category: 'system',
    icon_emoji: '🪪',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'We couldn’t confirm your ID',
    message: (d) => d.reason || 'Please send clearer photos and we’ll look again.',
    actionUrl: () => '/verify/identity',
  },
  identity_needs_more_info: {
    category: 'system',
    icon_emoji: '🪪',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'We need another look at your ID',
    message: (d) => d.reason || 'Please send your photos again.',
    actionUrl: () => '/verify/identity',
  },
  system_alert: {
    category: 'system',
    icon_emoji: '🔔',
    color: 'info',
    defaultChannels: IN_APP_ONLY,
    prefPath: null,
    title: (d) => d.title || 'System notice',
    message: (d) => d.message || 'You have a new system notification.',
    actionUrl: (d) => d.action_url || null,
  },
  // ── Monthly draw ────────────────────────────────────────────────────────
  draw_won: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'You won the monthly draw',
    message: (d) =>
      `You won ${money(d) || 'the prize'} in the ${d.draw_title || 'monthly draw'}. Claim it by ${dayOf(d.claim_by) || 'the date on the page'}.`,
    actionUrl: (d) => (d.draw_id ? `/sweepstakes/${d.draw_id}/claim` : '/sweepstakes'),
  },
  draw_claim_approved: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your prize claim is approved',
    message: (d) =>
      `We’re sending ${money(d) || 'your prize'} to the bank account you gave us.`,
    actionUrl: (d) => (d.draw_id ? `/sweepstakes/${d.draw_id}/claim` : '/sweepstakes'),
  },
  draw_claim_rejected: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'warning',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'About your prize claim',
    message: (d) =>
      `${d.final ? 'We can’t pay this prize' : `Please check your claim and send it again by ${dayOf(d.claim_by) || 'the deadline'}`}. ${d.reason || ''}`.trim(),
    actionUrl: (d) => (d.draw_id ? `/sweepstakes/${d.draw_id}/claim` : '/sweepstakes'),
  },
  draw_paid: {
    category: 'business',
    icon_emoji: '🎟️',
    color: 'success',
    defaultChannels: ALL,
    prefPath: null,
    title: () => 'Your prize is on its way',
    message: (d) =>
      `We’ve sent ${money(d) || 'your prize'}${d.ending ? ` to your account ending ${d.ending}` : ''}. Banks can take a few days to show it.`,
    actionUrl: (d) => (d.draw_id ? `/sweepstakes/${d.draw_id}/claim` : '/sweepstakes'),
  },
  admin_message: {
    category: 'system',
    icon_emoji: '📣',
    color: 'primary',
    defaultChannels: ['in_app', 'email'],
    prefPath: null,
    title: (d) => d.title || 'A message from Honest Need',
    message: (d) => d.message || 'You have a new message from the team.',
    actionUrl: (d) => d.action_url || null,
  },
};

/** Returns the registry entry for a type, or null if unknown. */
function getType(type) {
  return REGISTRY[type] || null;
}

/** All registered type keys (used to keep the Notification model enum in sync). */
function allTypeKeys() {
  return Object.keys(REGISTRY);
}

module.exports = { REGISTRY, getType, allTypeKeys };
