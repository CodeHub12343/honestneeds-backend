/**
 * WebSocket Notifications Service
 * Manages WebSocket connections for real-time notifications
 * Handles message broadcasting, user-specific notifications, and cleanup
 */

const WebSocket = require('ws');
const winstonLogger = require('../utils/winstonLogger');
const { checkSession, onSessionsChanged } = require('../utils/session');

class WebSocketNotificationService {
  constructor() {
    this.clients = new Map(); // userId -> Set<WebSocket>
  }

  /**
   * Setup WebSocket server
   */
  setupServer(server) {
    this.wss = new WebSocket.Server({ server, path: '/api/notifications', maxPayload: 4096 });

    this.wss.on('connection', (ws, req) => {
      this.handleConnection(ws, req);
    });

    winstonLogger.info('✅ WebSocket server initialized', { path: '/api/notifications' });
  }

  /**
   * Handle new WebSocket connection
   */
  async handleConnection(ws, req) {
    try {
      // Authenticate the connection: the `token` query param must be a valid
      // JWT. The userId is derived from the verified token — never trusted
      // from the client directly (prevents impersonation).
      const url = new URL(req.url, `http://${req.headers.host}`);
      const token = url.searchParams.get('token');

      if (!token) {
        winstonLogger.warn('❌ WebSocket connection rejected: missing token');
        ws.close(1008, 'Missing authentication token');
        return;
      }

      let userId;
      let decoded;
      try {
        // Hold anything they send until we know who they are
        ws.pause?.();
        ({ decoded } = await checkSession(token));
        userId = decoded.userId;
        ws.resume?.();
        if (ws.readyState !== WebSocket.OPEN) return; // left while we checked
      } catch (authError) {
        winstonLogger.warn('❌ WebSocket connection rejected: invalid token', {
          error: authError.message,
        });
        ws.resume?.(); // a paused connection never finishes closing
        ws.close(1008, 'Invalid or expired authentication token');
        return;
      }

      if (!userId) {
        winstonLogger.warn('❌ WebSocket connection rejected: token missing userId');
        ws.close(1008, 'Invalid token payload');
        return;
      }

      // Add to clients map
      if (!this.clients.has(userId)) {
        this.clients.set(userId, new Set());
      }
      this.clients.get(userId).add(ws);

      winstonLogger.info('✅ WebSocket client connected', {
        userId,
        totalClients: this.clients.size,
        clientConnectionsForUser: this.clients.get(userId).size,
      });

      // Nothing is replayed: anything missed is already in their messages and
      // notifications, which the app reads again whenever it reconnects.
      ws.token = token;
      ws.endsAt = decoded.exp * 1000;
      ws.lastSeen = Date.now();
      this.keepTidy();

      // Setup message handler
      ws.on('message', (data) => {
        ws.lastSeen = Date.now();
        try {
          const message = JSON.parse(data);
          this.handleMessage(userId, message, ws);
        } catch (err) {
          winstonLogger.error('Error parsing WebSocket message:', {
            error: err.message,
            userId,
            data: data.toString().substring(0, 100),
          });
        }
      });

      // Setup close handler
      ws.on('close', () => {
        const userConnections = this.clients.get(userId);
        if (userConnections) {
          userConnections.delete(ws);
          if (userConnections.size === 0) {
            this.clients.delete(userId);
          }
        }
        winstonLogger.info('📤 WebSocket client disconnected', {
          userId,
          remainingClientsForUser: userConnections?.size || 0,
        });
      });

      // Setup error handler
      ws.on('error', (error) => {
        winstonLogger.error('WebSocket error', {
          userId,
          error: error.message,
        });
      });
    } catch (error) {
      winstonLogger.error('Error handling WebSocket connection:', {
        error: error.message,
        stack: error.stack,
      });
      ws.close(1011, 'Internal server error');
    }
  }

  /**
   * Handle incoming WebSocket messages
   */
  handleMessage(userId, message, ws) {
    winstonLogger.debug('📨 Incoming WebSocket message', {
      userId,
      type: message.type,
    });

    switch (message.type) {
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
        break;

      case 'subscribe':
        // User can subscribe to specific channels
        if (!ws.subscriptions) {
          ws.subscriptions = new Set();
        }
        ws.subscriptions.add(message.channel);
        winstonLogger.info('User subscribed to channel', {
          userId,
          channel: message.channel,
        });
        break;

      case 'unsubscribe':
        if (ws.subscriptions) {
          ws.subscriptions.delete(message.channel);
        }
        break;

      case 'typing':
        // Relay a transient typing indicator to the other participant.
        // userId is the authenticated sender (trusted); to_user_id is the recipient.
        this.passTyping(userId, message, ws);
        break;

      default:
        winstonLogger.warn('Unknown WebSocket message type', {
          userId,
          type: message.type,
        });
    }
  }

  /** Tell the other person in a conversation, and nobody else, that someone is writing. */
  async passTyping(userId, message, ws) {
    const id = String(message.conversation_id || '');
    if (!id || id.length > 60) return;
    try {
      ws.talks = ws.talks || new Map();
      let talk = ws.talks.get(id);
      if (!talk || talk.until < Date.now()) {
        const Conversation = require('../models/Conversation');
        const found = await Conversation.findOne({ conversation_id: id, participants: userId })
          .select('participants participant_state.has_blocked')
          .lean();
        const shut = !found || found.participant_state.some((s) => s.has_blocked);
        talk = {
          until: Date.now() + 60 * 1000,
          to: shut ? null : String(found.participants.find((p) => String(p) !== String(userId)) || ''),
        };
        if (ws.talks.size > 50) ws.talks.clear();
        ws.talks.set(id, talk);
      }
      if (talk.to) {
        this.notifyUser(talk.to, { type: 'typing', data: { conversation_id: id, user_id: userId, is_typing: !!message.is_typing } });
      }
    } catch (error) {
      winstonLogger.debug('Typing notice not passed on', { error: error.message });
    }
  }

  isOnline(userId) {
    return [...(this.clients.get(String(userId)) || [])].some((ws) => ws.readyState === WebSocket.OPEN);
  }

  /** After a logout, password change or suspension: close any connection that's no longer allowed. */
  async recheck(userId) {
    for (const ws of this.clients.get(String(userId)) || []) {
      try {
        await checkSession(ws.token);
      } catch (error) {
        if (error.sessionRefused) ws.close(1008, 'Logged out');
      }
    }
  }

  /** Every half minute, let go of connections that went silent or whose login ran out. */
  keepTidy() {
    if (this.tidying) return;
    this.tidying = setInterval(() => {
      const now = Date.now();
      this.clients.forEach((all) =>
        all.forEach((ws) => {
          if (now - ws.lastSeen > 90 * 1000) ws.terminate();
          else if (now > ws.endsAt) ws.close(1008, 'Login ran out');
        })
      );
    }, 30 * 1000);
    this.tidying.unref();
  }

  /**
   * Send notification to specific user
   */
  notifyUser(userId, message) {
    const userConnections = this.clients.get(userId);

    if (!userConnections || userConnections.size === 0) {
      // Queue message for when user comes online (skip for transient frames)
      return false;
    }

    const payload = JSON.stringify({
      ...message,
      timestamp: new Date().toISOString(),
    });

    let sent = false;
    userConnections.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
        sent = true;
      }
    });

    if (sent) {
      winstonLogger.debug('📤 Notification sent to user', {
        userId,
        type: message.type,
      });
    }

    return sent;
  }

  /**
   * Broadcast notification to all connected users
   */
  broadcastNotification(message) {
    const payload = JSON.stringify({
      ...message,
      timestamp: new Date().toISOString(),
    });

    let sent = 0;
    this.clients.forEach((connections) => {
      connections.forEach((ws) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(payload);
          sent++;
        }
      });
    });

    winstonLogger.info('📢 Notification broadcasted', {
      type: message.type,
      sentTo: sent,
      totalClients: this.clients.size,
    });
  }

  /**
   * Notify campaign event
   */
  notifyCampaignEvent(userId, eventType, campaignData) {
    return this.notifyUser(userId, {
      type: 'campaign_event',
      eventType,
      data: campaignData,
    });
  }

  /**
   * Notify donation
   */
  notifyDonation(userId, donationData) {
    return this.notifyUser(userId, {
      type: 'donation_received',
      data: donationData,
    });
  }

  /**
   * Notify milestone
   */
  notifyMilestone(userId, campaignData, milestonePercentage) {
    return this.notifyUser(userId, {
      type: 'milestone_reached',
      data: {
        ...campaignData,
        milestonePercentage,
      },
    });
  }

  /**
   * Get connected users count
   */
  getConnectedUsersCount() {
    return this.clients.size;
  }

  /**
   * Get total connected clients
   */
  getTotalClientsCount() {
    let total = 0;
    this.clients.forEach((connections) => {
      total += connections.size;
    });
    return total;
  }

  /**
   * Cleanup method
   */
  cleanup() {
    this.clients.forEach((connections) => {
      connections.forEach((ws) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      });
    });
    this.clients.clear();
    winstonLogger.info('WebSocketNotificationService cleaned up');
  }
}

const service = new WebSocketNotificationService();
onSessionsChanged((userId) => service.recheck(userId));

module.exports = service;
