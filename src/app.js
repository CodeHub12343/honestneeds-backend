require('dotenv').config();


// Validate environment configuration before anything else
const { validateEnvironment } = require('./config/environment');


try {
  validateEnvironment();
} catch (error) {
  console.error('[STARTUP] Environment validation failed:', error.message);
  process.exit(1);
}

const { badIdIsNotFound, hideInternals, keepRunning } = require('./middleware/safeErrors');
keepRunning();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');

let logger;
try {
  logger = require('./utils/winstonLogger');
  if (typeof logger.error !== 'function') {
    throw new Error('Logger does not have error method');
  }
} catch (error) {
  console.error('[STARTUP] CRITICAL: Failed to load logger:', error.message);
  console.error('[STARTUP] Stack:', error.stack);
  process.exit(1);
}

let requestLogger;
try {
  const middleware = require('./middleware/requestLogger');
  requestLogger = middleware.requestLogger;
} catch (error) {
  logger.error('Failed to load requestLogger middleware', { message: error.message });
  throw error;
}

let errorHandler;
try {
  const eh = require('./middleware/errorHandler');
  errorHandler = eh.errorHandler;
} catch (error) {
  logger.error('Failed to load errorHandler middleware',  { message: error.message });
  throw error;
}

let errorTracker;
try {
  errorTracker = require('./utils/errorTracker');
} catch (error) {
  logger.error('Failed to load errorTracker', { message: error.message });
  throw error;
}

const app = express();

// Render (and any PaaS) terminates TLS at a proxy and forwards the real client
// IP in X-Forwarded-For. Without this, express-rate-limit sees the proxy's IP
// for every request — so all users share one rate-limit bucket, and it logs
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on each call.
//
// `1` trusts exactly one hop (the platform proxy) rather than `true`, which
// would trust the whole chain and let a client spoof its own IP by sending a
// forged X-Forwarded-For header.
app.set('trust proxy', 1);

// Security Middleware
app.use(helmet());

// Which websites may use this API from a visitor's browser. For another address,
// such as a test copy of the site, list it in ALLOWED_ORIGINS (commas between).
// Never a pattern: anyone can register a name like honestneeds-x.vercel.app.
const allowedOrigins = new Set(
  [
    process.env.FRONTEND_URL,
    'https://honestneed.com',
    'https://www.honestneed.com',
    'https://honestneeds.onrender.com',
    'https://honestneeds.vercel.app',
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
  ]
    .map((origin) => origin?.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);
const corsOptions = {
  origin(origin, callback) {
    // On your own computer any address may ask. Refusing leaves the headers out,
    // and the browser does the rest.
    callback(null, process.env.NODE_ENV !== 'production' || !origin || allowedOrigins.has(origin));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Accept',
    'Origin',
    'X-Requested-With',
    'X-User-ID',
    'x-user-id',
  ],
  exposedHeaders: ['Content-Range', 'X-Content-Range', 'Content-Length'],
  maxAge: 86400, // 24 hours
};

app.use(cors(corsOptions));

// Uploaded pictures are public and need no login, so any page may show them.
app.use('/uploads', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.removeHeader('Access-Control-Allow-Credentials');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  // An uploaded file must never run as a page of ours
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  next();
});

// Static File Serving - Serve uploaded files
app.use('/uploads', express.static('uploads', {
  index: false, // Prevent directory listing
}));

// Rate Limiting
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  // One page makes up to a dozen requests, and a family or office shares an
  // address, so a small number here locks out real people.
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS, 10) || 1000,
  message: { success: false, error: 'TOO_MANY_REQUESTS', message: 'That’s a lot of requests in a short time. Wait a few minutes, then try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/', limiter);
app.use('/api/', badIdIsNotFound, hideInternals);

// ✅ CRITICAL: Stripe Webhook Routes MUST be before body parsers
// Webhook needs raw body for signature verification (express.raw middleware)
// If body parsers consume the body first, signature verification fails
app.use('/api/webhooks', require('./routes/webhookRoutes'));

// Body parsers come after the webhooks, which need the untouched bytes. Files
// are sent as multipart forms, so nothing here needs to be large.
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));
app.use(require('./middleware/cleanInput'));

// Cookie Parser Middleware - parses cookies from requests
app.use(cookieParser());

// ✅ NEW: Referral Middleware - Track share referrals early
const { referralMiddleware } = require('./middleware/referralMiddleware');
app.use(referralMiddleware());

// Locale resolver — attaches req.locale on every request. Mounted after body
// parsers + cookie parser so it can read the nf_locale cookie; mounted before
// route handlers so every endpoint has req.locale available. Note: for routes
// behind authMiddleware, req.user.locale wins — that resolution happens inside
// the resolver itself when authMiddleware has already populated req.user.
app.use(require('./middleware/localeResolver'));

// Request Logging Middleware
app.use(requestLogger);

// Health Check Routes
app.use('/health', require('./routes/healthRoutes'));

// Root Endpoint
app.get('/', (req, res) => {
  res.status(200).json({
    message: 'HonestNeed Backend API',
    version: '1.0.0',
    endpoints: {
      health: 'GET /health',
      auth: 'POST /api/auth/*',
      campaigns: 'GET/POST /api/campaigns',
      documentation: 'https://api.honestneed.com/docs',
    },
  });
});

// API Routes
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/users', require('./routes/userRoutes'));
// Drafts, deleted and turned-down campaigns are hidden from everyone but their owner
app.use('/api/campaigns/:campaignRef', require('./utils/campaignAccess').campaignGate);
app.use('/api/campaigns', require('./routes/campaignRoutes'));
// ✅ NEW: Prayer Support Feature Routes (prayer submission, moderation, analytics)
app.use('/api/campaigns', require('./routes/prayerRoutes'));
app.use('/api', require('./routes/prayerRoutes')); // For admin prayer endpoints
app.use('/api/donations', require('./routes/donationRoutes'));
// ✅ DEPRECATED: Old entry-based sweepstakes system (removed ~95%)
// app.use('/api/sweepstakes', require('./routes/sweepstakesRoutes'));
// ✅ NEW: Simplified sweepstakes system (v2) - monthly random drawing
app.use('/api/sweepstakes', require('./routes/simpleSweepstakesRoutes'));
// Prayer moderation & analytics (separate feature) — mounted before the
// general admin router so its more specific prefix matches first.
app.use('/api/admin/prayers', require('./routes/adminPrayerRoutes'));
// ✅ Admin System (AD-01..AD-10) — rebuilt from scratch with granular RBAC,
// per-route permissions, and full audit logging. See src/routes/admin/index.js.
app.use('/api/admin', require('./routes/admin'));
// Members reporting a campaign, post, comment or video
app.use('/api/reports', require('./routes/reportRoutes'));
app.use('/api/payment-methods', require('./routes/paymentMethodRoutes'));
app.use('/api/volunteers', require('./routes/volunteerRoutes'));
app.use('/api/analytics', require('./routes/analyticsRoutes'));
// ✅ NEW: Comprehensive Metrics & Reporting (time-series, trends, cohorts, predictions)
app.use('/api/metrics', require('./routes/metricsRoutes'));
app.get('/api/share/leaderboard', require('./controllers/ShareController').getLeaderboard);
// ✅ NEW: WebSocket Notifications & Real-time Updates (Phase 4)
app.use('/api/notifications', require('./routes/notificationRoutes'));

// ✅ NEW: Direct Messaging (1:1 conversations) - MS-01, MS-07, MS-08
app.use('/api/messages', require('./routes/messageRoutes'));

// ✅ NEW: Trust & Verification (Profile Level 2) - CP-11 / SE-06
app.use('/api/verification', require('./routes/verificationRoutes'));

// ✅ NEW: AI Subsystem (AI-01..AI-12) - advisor, writer, optimizer, fraud,
// moderation, recommendations, matchmaking, quests, team builder, coach, viral score
app.use('/api/ai', require('./routes/aiRoutes'));

// ✅ NEW: Prayer Notification Routes (Phase 5 - Multi-channel notifications)
app.use('/api/prayers/notifications', require('./routes/prayerNotificationRoutes'));

// ✅ NEW: Wallet & Payout Routes (40+ endpoints for wallet management, withdrawals, and payouts)
app.use('/api/wallet', require('./routes/walletRoutes'));

// ✅ NEW: Uploads Routes (serve uploaded campaign images and files)
app.use('/api/uploads', require('./routes/uploadsRoutes'));

// ✅ NEW: Campaign Boost Routes (visibility enhancement with Stripe integration)
app.use('/api/boosts', require('./routes/boostRoutes'));

// ✅ NEW: Sponsorship Routes (tier selection, checkout, onboarding, admin management)
app.use('/api/sponsorships', require('./routes/sponsorshipRoutes'));

// ✅ NEW: Business Features (BU-01..BU-07)
// Profiles, directory, analytics, CSR reporting, verification badge.
app.use('/api/business', require('./routes/businessRoutes'));
// BU-06 Volunteer opportunity posting + applications.
app.use('/api/opportunities', require('./routes/opportunityRoutes'));
// BU-07 Product/service giveaways + claims.
app.use('/api/giveaways', require('./routes/giveawayRoutes'));
// VO-08 Hope Responder Program ("Need Now") — enrollment + emergency dispatch.
app.use('/api/hope-responders', require('./routes/hopeResponderRoutes'));

// Phase 4 — video platform + community feed + public config read
app.use('/api/videos', require('./routes/videoRoutes'));
app.use('/api/community', require('./routes/communityRoutes'));
app.use('/api/public-config', require('./routes/publicConfigRoutes'));

// Sponsorship Pool portal — public snapshot + user queue position.
// Admin grant endpoint is mounted under /api/admin from routes/admin/index.js.
app.use('/api/upgrade-portal', require('./routes/upgradePortalRoutes'));

// Feature discovery — one registry powers home-page hero, /whats-new, nav dots.
app.use('/api/feature-spotlights', require('./routes/featureSpotlightRoutes'));

// Phase 5 — social-media distribution (OAuth + aggregator)
app.use('/api/social', require('./routes/socialRoutes'));

// Phase 7 — Veterans / Battle Buddies
app.use('/api/veterans', require('./routes/veteranRoutes'));

// Phase 9 — Customer support (user surface; staff lives under /api/admin/support)
app.use('/api/support', require('./routes/supportRoutes'));

// ✅ NEW: Rewards & Gamification (RG-02..RG-21)
// XP/levels/badges, streaks, leaderboards, missions, golden tickets, viral
// multiplier, hope meter, teams, community challenges, treasure hunts,
// miracle mode, swipe feed.
app.use('/api/gamification', require('./routes/gamificationRoutes'));

// ✅ NOTE: Stripe Webhook Routes already registered at the top, before body parsers

// ✅ NEW: Referral Tracking Routes
const { recordReferralClick, generateReferralUrl, validateReferralUrl } = require('./middleware/referralMiddleware');
const { authMiddleware } = require('./middleware/authMiddleware');
app.post('/api/referral/track', recordReferralClick);
app.post('/api/referral/generate-url', authMiddleware, generateReferralUrl);
app.post('/api/referral/validate-url', validateReferralUrl);

// ⚠️ CRITICAL: Generic catch-all MUST be LAST - after ALL specific /api/* routes
app.use('/api', require('./routes/shareRoutes')); // User share analytics endpoints: /user/shares, /user/referral-performance

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: 'The requested endpoint does not exist',
    },
  });
});

// Global Error Handler (must be last)
app.use(errorHandler);

// MongoDB Connection
const connectDB = async () => {
  try {
    const mongoose = require('mongoose');
    const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/honestneed-dev';
    
    logger.info('Connecting to MongoDB...', { uri: mongoUri.replace(/:[^:@]*@/, ':***@') });
    
    await mongoose.connect(mongoUri, {
      // The connection URI has no database path, so without dbName Mongoose
      // silently uses the default "test" database. Pin it to MONGODB_DB.
      dbName: process.env.MONGODB_DB || 'honestneed-dev',
      // A slow line can need ten seconds or more for the first connection
      serverSelectionTimeoutMS: 15000,
      socketTimeoutMS: 10000,
      connectTimeoutMS: 15000,
      retryWrites: true,
      w: 'majority',
    });
    
    logger.info('✅ MongoDB connected successfully');
    
    // Connection event handlers
    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected');
    });

    mongoose.connection.on('error', (err) => {
      logger.error('MongoDB connection error:', { message: err.message });
    });

    return mongoose.connection;
  } catch (error) {
    logger.error('Failed to connect to MongoDB', {
      message: error.message,
      uri: process.env.MONGODB_URI?.replace(/:[^:@]*@/, ':***@'),
    });
    throw error;
  }
};

// Start Server
// Hosting services set PORT; API_PORT is for running it on your own computer.
const PORT = process.env.API_PORT || process.env.PORT || 5000;

const startServer = async () => {
  try {
    // ✅ NEW: Import HTTP and NotificationService for WebSocket
    const http = require('http');
    const NotificationService = require('./websocket/NotificationService');
    // DISABLED: Socket.io not installed, enable when needed
    // const socketIO = require('socket.io');
    // const { initializeSocketHandlers } = require('./websocket/socketHandlers');

    // The database first. A short network problem shouldn't keep the site down,
    // so try for a few minutes before giving up.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await connectDB();
        break;
      } catch (error) {
        if (attempt >= 10) throw error;
        logger.warn(`Trying the database again (${attempt + 1} of 10)`);
        await new Promise((done) => setTimeout(done, 5000));
      }
    }
    
    // ✅ NEW: Create HTTP server with WebSocket support
    const server = http.createServer(app);
    
    // ✅ NEW: Setup WebSocket server for real-time notifications (Phase 4)
    NotificationService.setupServer(server);
    logger.info('✅ WebSocket server configured for /api/notifications');
    
    // DISABLED: Socket.io not installed (install with: npm install socket.io)
    // const io = new socketIO(server, {
    //   cors: {
    //     origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    //     credentials: true,
    //     methods: ['GET', 'POST'],
    //   },
    //   transports: ['websocket', 'polling'],
    //   reconnection: true,
    //   reconnectionDelay: 1000,
    //   reconnectionDelayMax: 5000,
    //   reconnectionAttempts: 5,
    // });
    //
    // // Initialize Socket.io handlers for real-time updates
    // initializeSocketHandlers(io);
    logger.info('✅ Server initialized (Socket.io disabled - install with: npm install socket.io)');
    
    // ✅ NEW: Register Prayer Support Event Handlers
    const { registerPrayerEventHandlers } = require('./events/prayerEventHandlers');
    registerPrayerEventHandlers();
    logger.info('✅ Prayer Support event handlers registered');

    // ✅ NEW: Register Gamification (XP/badges) Event Handlers
    const { registerGamificationEventHandlers } = require('./events/gamificationEventHandlers');
    registerGamificationEventHandlers();
    logger.info('✅ Gamification event handlers registered');

    // ✅ NEW: Register unified Notification Event Handlers (in-app + realtime + email)
    const { registerNotificationEventHandlers } = require('./events/notificationEventHandlers');
    registerNotificationEventHandlers();
    logger.info('✅ Notification event handlers registered');

    // ✅ FIX: Campaign lifecycle events are emitted on CampaignService's LOCAL
    // emitter, but the email handlers (campaignEventHandlers) and creator-XP
    // handlers (gamificationEventHandlers) subscribe to the GLOBAL EventBus —
    // which nothing bridged, so neither ever fired. Bridge the local emitter
    // onto the EventBus, then register the email handlers.
    const EventBusInstance = require('./events/EventBus');
    const campaignEmitter = require('./services/CampaignService').getEventEmitter();
    ['campaign:created', 'campaign:published', 'campaign:updated', 'campaign:paused', 'campaign:completed'].forEach(
      (evt) => {
        campaignEmitter.on(evt, (data) => {
          EventBusInstance.publishEvent(evt, data).catch((err) =>
            logger.error('Campaign event bridge failed', { evt, error: err.message })
          );
        });
      }
    );
    require('./events/campaignEventHandlers').registerAll();
    logger.info('✅ Campaign lifecycle email handlers registered (bridged local emitter → EventBus)');

    // ✅ NEW: Seed default RG-18 missions (idempotent)
    try {
      const MissionService = require('./services/MissionService');
      await MissionService.seedDefaultMissions();
    } catch (error) {
      logger.error('Failed to seed default missions', { error: error.message });
    }
    
    // Must come before the job that closes campaigns
    let mayClose = true;
    try {
      await require('./jobs/ExtendOverdueOnce')();
    } catch (error) {
      mayClose = false;
      logger.error('Could not give overdue campaigns more time, so none will be closed until the next start', { error: error.message });
    }

    // Initialize background jobs
    const ProcessShareHoldsJob = require('./jobs/ProcessShareHolds');
    const CompleteExpiredCampaignsJob = require('./jobs/CompleteExpiredCampaigns');
    const ExpireBoostsJob = require('./jobs/ExpireBoosts');
    const DecayCommunityBoostsJob = require('./jobs/DecayCommunityBoosts');
    const CheckSharePayoutReadinessJob = require('./jobs/CheckSharePayoutReadiness');
    const PromoWalletReconciliationJob = require('./jobs/PromoWalletReconciliation');
    const UpgradePortalReconciliationJob = require('./jobs/UpgradePortalReconciliation');
    const cron = require('node-cron');
    const PurgeIdentityPhotosJob = require('./jobs/PurgeIdentityPhotos');

    // ID photos go 90 days after a decision, as members are promised.
    cron.schedule('20 3 * * *', async () => {
      try {
        logger.info('ID photo deletion finished', await PurgeIdentityPhotosJob.run());
      } catch (error) {
        logger.error('ID photo deletion failed', { error: error.message });
      }
      try {
        logger.info('Business paper deletion finished', await require('./jobs/PurgeBusinessPapers').run());
      } catch (error) {
        logger.error('Business paper deletion failed', { error: error.message });
      }
    });

    // Phase 6 — nightly promo-wallet reconciliation at 03:00 UTC.
    cron.schedule('0 3 * * *', async () => {
      logger.info('⏰ Starting scheduled PromoWalletReconciliation job');
      try {
        const result = await PromoWalletReconciliationJob.run();
        logger.info('✅ PromoWalletReconciliation job completed', result);
      } catch (error) {
        logger.error('❌ PromoWalletReconciliation job failed', { error: error.message });
      }
    });
    logger.info('📅 PromoWalletReconciliation job scheduled daily at 03:00 UTC');

    // Upgrade portal — pool-funded request / ledger consistency check.
    // Runs 10 minutes after the wallet recon so that any auto-correction the
    // wallet job applied is reflected in this scan.
    cron.schedule('10 3 * * *', async () => {
      logger.info('⏰ Starting scheduled UpgradePortalReconciliation job');
      try {
        const result = await UpgradePortalReconciliationJob.run();
        logger.info('✅ UpgradePortalReconciliation job completed', result);
      } catch (error) {
        logger.error('❌ UpgradePortalReconciliation job failed', { error: error.message });
      }
    });
    logger.info('📅 UpgradePortalReconciliation job scheduled daily at 03:10 UTC');


    // Schedule ProcessShareHolds job to run hourly at minute 0
    const shareHoldsJob = cron.schedule('0 * * * *', async () => {
      logger.info('⏰ Starting scheduled ProcessShareHolds job');
      try {
        const result = await ProcessShareHoldsJob.run();
        logger.info('✅ ProcessShareHolds job completed', result);
      } catch (error) {
        logger.error('❌ ProcessShareHolds job failed', { error: error.message });
      }
    });
    
    logger.info('📅 ProcessShareHolds job scheduled to run hourly');

    // Hourly, so a campaign ends close to when its page says it will
    const completeExpiredCampaignsJob = cron.schedule('5 * * * *', async () => {
      if (!mayClose) return;
      logger.info('⏰ Starting scheduled CompleteExpiredCampaigns job');
      try {
        const result = await CompleteExpiredCampaignsJob.run();
        logger.info('✅ CompleteExpiredCampaigns job completed', result);
      } catch (error) {
        logger.error('❌ CompleteExpiredCampaigns job failed', { error: error.message });
      }
    });

    logger.info('📅 CompleteExpiredCampaigns job scheduled to run hourly');

    // Schedule ExpireBoosts job to run hourly — deactivates expired boosts and
    // clears Campaign.is_boosted/current_boost_tier so expired campaigns stop
    // ranking at the top of listings.
    const expireBoostsJob = cron.schedule('0 * * * *', async () => {
      logger.info('⏰ Starting scheduled ExpireBoosts job');
      try {
        const result = await ExpireBoostsJob.run();
        logger.info('✅ ExpireBoosts job completed', result);
      } catch (error) {
        logger.error('❌ ExpireBoosts job failed', { error: error.message });
      }
    });

    logger.info('📅 ExpireBoosts job scheduled to run hourly');

    // Schedule DecayCommunityBoosts daily — applies time decay to the COMMUNITY
    // (peer) boost score so "trending" reflects current energy rather than one
    // old burst of boosts. Paid boosts are handled by ExpireBoosts above.
    const decayCommunityBoostsJob = cron.schedule('30 3 * * *', async () => {
      logger.info('⏰ Starting scheduled DecayCommunityBoosts job');
      try {
        const result = await DecayCommunityBoostsJob.run();
        logger.info('✅ DecayCommunityBoosts job completed', result);
      } catch (error) {
        logger.error('❌ DecayCommunityBoosts job failed', { error: error.message });
      }
    });

    logger.info('📅 DecayCommunityBoosts job scheduled to run daily at 03:30 UTC');

    // Schedule CheckSharePayoutReadiness daily — pauses paid sharing on Share
    // Campaigns whose owner no longer has a usable payout method, so sharers
    // stop accruing rewards nobody can settle.
    const checkSharePayoutReadinessJob = cron.schedule('0 4 * * *', async () => {
      logger.info('⏰ Starting scheduled CheckSharePayoutReadiness job');
      try {
        const result = await CheckSharePayoutReadinessJob.run();
        logger.info('✅ CheckSharePayoutReadiness job completed', result);
      } catch (error) {
        logger.error('❌ CheckSharePayoutReadiness job failed', { error: error.message });
      }
    });

    logger.info('📅 CheckSharePayoutReadiness job scheduled to run daily at 04:00 UTC');

    // Partnerships that have run their full time come off the sponsor wall.
    cron.schedule('40 3 * * *', async () => {
      try {
        logger.info('Finished sponsorships taken down', await require('./services/SponsorshipService').expireOld());
      } catch (error) {
        logger.error('Taking down finished sponsorships failed', { error: error.message });
      }
    });

    // The monthly draw has no schedule: staff pick the winner from the admin page.

    // ✅ NEW: RG-08/20/21 Community challenge lifecycle tick (activate scheduled,
    // complete & award expired). Runs every 15 minutes.
    const challengeStatusJob = cron.schedule('*/15 * * * *', async () => {
      try {
        const CommunityChallengeService = require('./services/CommunityChallengeService');
        const result = await CommunityChallengeService.refreshStatuses();
        if (result.activated || result.completed) {
          logger.info('✅ Community challenge statuses refreshed', result);
        }
      } catch (error) {
        logger.error('❌ Community challenge refresh failed', { error: error.message });
      }
    });
    logger.info('📅 Community challenge lifecycle job scheduled (every 15 minutes)');

    // F-4: Payout reminders — nudge creators with unpaid sharer claims (and
    // optionally auto-cancel long-unpaid claims). Runs every 6 hours.
    const PayoutRemindersJob = require('./jobs/PayoutReminders');
    const payoutRemindersJob = cron.schedule('0 */6 * * *', async () => {
      logger.info('⏰ Starting scheduled PayoutReminders job');
      try {
        const result = await PayoutRemindersJob.run();
        logger.info('✅ PayoutReminders job completed', result);
      } catch (error) {
        logger.error('❌ PayoutReminders job failed', { error: error.message });
      }
    });
    logger.info('📅 PayoutReminders job scheduled (every 6 hours)');

    // ✅ CHANGED: Use server.listen instead of app.listen for WebSocket support
    server.listen(PORT, () => {
      logger.info(`HonestNeed API starting on port ${PORT}`);
      logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
      logger.info(`MongoDB: ${process.env.MONGODB_URI?.replace(/:[^:@]*@/, ':***@')}`);
      logger.info('✅ All background jobs initialized');
      logger.info('✅ WebSocket server ready for real-time updates on /api/notifications');
    });

    // DISABLED: Socket.io instance storage
    // app.io = io;
    
    // Cleanup on shutdown gracefully
    process.on('SIGTERM', () => {
      logger.warn('SIGTERM signal received: closing HTTP and WebSocket servers');
      NotificationService.cleanup();
      server.close();
      process.exit(0);
    });

    process.on('SIGINT', () => {
      logger.warn('SIGINT signal received: closing HTTP and WebSocket servers');
      NotificationService.cleanup();
      server.close();
      process.exit(0);
    });
  } catch (error) {
    logger.error('Failed to start server', { message: error.message });
    process.exit(1);
  }
};

// Graceful shutdown (Note: handled inside startServer now)
// This is kept for reference but actual shutdown handlers are in startServer

// Export for testing
module.exports = app;

// Start server if not in test environment
if (process.env.NODE_ENV !== 'test') {
  startServer();
}
