/**
 * Messaging Service
 * Business logic for the direct (1:1) messaging system.
 *
 * Responsibilities:
 *  - Create / fetch conversations (one thread per participant pair + context)
 *  - Send, edit, and delete messages
 *  - Track unread counts and read receipts per participant
 *  - Archive / mute / block / soft-delete threads per participant
 *  - Fan out delivery side effects: real-time WebSocket push, in-app
 *    notification record, and best-effort transactional email
 *
 * All delivery side effects are best-effort and never block the core write.
 */

const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Campaign = require('../models/Campaign');
const wsNotificationService = require('../websocket/NotificationService');
const { winstonLogger } = require('../utils/logger');

/**
 * Domain error with an attached HTTP status code so the controller can map
 * failures to responses without sprinkling status logic through the service.
 */
class MessagingError extends Error {
  constructor(message, statusCode = 400, code = 'MESSAGING_ERROR') {
    super(message);
    this.name = 'MessagingError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const PERSON = 'display_name avatar_url role blocked deleted_at';

/** Pictures sent in messages live on our own Cloudinary account. */
const publicIdOf = (url) => /\/upload\/(?:v\d+\/)?(honestneed\/messages\/[^.?]+)/.exec(url || '')?.[1];

class MessagingService {
  /**
   * Get an existing conversation between two users for a context, or create it.
   *
   * @param {Object} params
   * @param {string} params.initiatorId - User starting/owning the action
   * @param {string} params.recipientId - The other participant
   * @param {string} [params.contextType='direct']
   * @param {string|null} [params.campaignId=null]
   * @param {string|null} [params.subject=null]
   * @returns {Promise<{ conversation: Object, created: boolean }>}
   */
  static async getOrCreateConversation({
    initiatorId,
    recipientId,
    contextType = 'direct',
    campaignId = null,
    subject = null,
  }) {
    if (!initiatorId || !recipientId) {
      throw new MessagingError('Both participants are required', 400, 'MISSING_PARTICIPANTS');
    }

    if (initiatorId.toString() === recipientId.toString()) {
      throw new MessagingError('You can’t message yourself', 400, 'SELF_CONVERSATION');
    }

    if (!mongoose.isValidObjectId(recipientId)) {
      throw new MessagingError('Invalid recipient id', 400, 'INVALID_RECIPIENT');
    }

    // Recipient must exist
    const recipient = await User.findById(recipientId).select('blocked deleted_at').lean();
    if (!recipient || recipient.blocked || recipient.deleted_at) {
      throw new MessagingError('This person can’t receive messages', 404, 'RECIPIENT_NOT_FOUND');
    }

    // If a campaign context is provided, validate it exists
    if (campaignId) {
      if (!mongoose.isValidObjectId(campaignId)) {
        throw new MessagingError('Invalid campaign id', 400, 'INVALID_CAMPAIGN');
      }
      const campaign = await Campaign.findById(campaignId).select('_id title').lean();
      if (!campaign) {
        throw new MessagingError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
      }
    }

    const pairKey = Conversation.buildPairKey(
      initiatorId,
      recipientId,
      contextType,
      campaignId
    );

    let conversation = await Conversation.findOne({ pair_key: pairKey });

    if (conversation) {
      if (conversation.getParticipantState(initiatorId)?.deleted) {
        await this.setState(conversation, initiatorId, { deleted: false, deleted_at: null });
      }
      return { conversation, created: false };
    }

    await this.refuseIfBlocked(initiatorId, recipientId);

    try {
      conversation = await Conversation.create({
        participants: [initiatorId, recipientId],
        pair_key: pairKey,
        context_type: contextType,
        campaign_id: campaignId,
        subject: subject || null,
        created_by: initiatorId,
        participant_state: [
          { user_id: initiatorId, unread_count: 0 },
          { user_id: recipientId, unread_count: 0 },
        ],
      });
    } catch (error) {
      // Two taps at once: the other one made it first.
      if (error.code !== 11000) throw error;
      return { conversation: await Conversation.findOne({ pair_key: pairKey }), created: false };
    }

    winstonLogger.info('💬 Conversation created', {
      conversationId: conversation.conversation_id,
      contextType,
      campaignId: campaignId || null,
    });

    return { conversation, created: true };
  }

  /** Change one person's own view of a conversation, without touching the other's. */
  static async setState(conversation, userId, fields) {
    const set = Object.fromEntries(Object.entries(fields).map(([k, v]) => [`participant_state.$.${k}`, v]));
    const { matchedCount } = await Conversation.updateOne(
      { _id: conversation._id, 'participant_state.user_id': userId },
      { $set: set },
      { timestamps: false }
    );
    if (!matchedCount) throw new MessagingError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND');
    const mine = conversation.getParticipantState(userId);
    if (mine) Object.assign(mine, fields);
  }

  /** A block covers every conversation between two people, not just the one it was set in. */
  static async refuseIfBlocked(me, them) {
    const shut = await Conversation.findOne({
      participants: { $all: [me, them] },
      'participant_state.has_blocked': true,
    })
      .select('participant_state')
      .lean();
    if (!shut) return;
    const byMe = shut.participant_state.some((s) => s.has_blocked && String(s.user_id) === String(me));
    throw new MessagingError(
      byMe ? 'You’ve blocked this person. Unblock them to write to them' : 'You can’t message this person',
      403,
      'CONVERSATION_BLOCKED'
    );
  }

  /**
   * Send a message in an existing conversation.
   */
  static async sendMessage({ conversation, senderId, body = '', attachments = [], isSystem = false }) {
    if (!conversation.isParticipant(senderId)) {
      throw new MessagingError('This isn’t your conversation', 403, 'NOT_PARTICIPANT');
    }
    const recipientId = conversation.getOtherParticipant(senderId);
    if (!recipientId) {
      throw new MessagingError('This person can’t receive messages', 400, 'NO_RECIPIENT');
    }
    const [recipient] = await Promise.all([
      User.findById(recipientId).select('blocked deleted_at').lean(),
      this.refuseIfBlocked(senderId, recipientId),
    ]);
    if (!recipient || recipient.blocked || recipient.deleted_at) {
      throw new MessagingError('This person can’t receive messages', 403, 'RECIPIENT_GONE');
    }

    const message = await Message.create({
      conversation_id: conversation._id,
      sender_id: senderId,
      recipient_id: recipientId,
      body: body || '',
      attachments: attachments || [],
      is_system: isSystem,
      delivered: true,
      delivered_at: new Date(),
    });

    // In one step, so two messages sent together are both counted.
    const now = await Conversation.findByIdAndUpdate(
      conversation._id,
      {
        $set: {
          last_message: {
            body: (body || '').slice(0, 200),
            sender_id: senderId,
            sent_at: message.created_at,
            is_system: isSystem,
          },
          'participant_state.$[them].archived': false,
          'participant_state.$[them].deleted': false,
          'participant_state.$[me].deleted': false,
        },
        $inc: { message_count: 1, 'participant_state.$[them].unread_count': 1 },
      },
      { new: true, arrayFilters: [{ 'them.user_id': recipientId }, { 'me.user_id': senderId }] }
    );

    // Best-effort: a failed notice never fails the message itself.
    this.dispatchDeliveries({ conversation: now || conversation, message, senderId, recipientId }).catch((err) => {
      winstonLogger.error('Failed to dispatch message deliveries', { messageId: message.message_id, error: err.message });
    });

    return message.toObject();
  }

  /** Tell the other person: live if they're here, and one notice per conversation in their list. */
  static async dispatchDeliveries({ conversation, message, senderId, recipientId }) {
    const sender = message.is_system ? null : await User.findById(senderId).select('display_name').lean();
    const senderName = sender?.display_name || 'Someone';
    const id = conversation.conversation_id;
    this.push(recipientId, 'new_message', {
      conversation_id: id,
      message_id: message.message_id,
      sender_id: message.sender_id,
      sender_name: message.is_system ? null : senderName,
      body: message.body,
      attachments: message.attachments,
      is_system: message.is_system,
      context_type: conversation.context_type,
      campaign_id: conversation.campaign_id || null,
      created_at: message.created_at,
    });

    const theirs = conversation.getParticipantState(recipientId);
    if (message.is_system || theirs?.muted) return;

    const waiting = theirs?.unread_count || 1;
    const preview = message.body ? message.body.slice(0, 140) : 'Sent you a photo';
    // Email only the first one they haven't read, and only when they aren't here to see it.
    const email = waiting === 1 && !wsNotificationService.isOnline(recipientId);
    const NotificationDispatcher = require('./NotificationDispatcher');
    await NotificationDispatcher.notify({
      userId: recipientId,
      type: 'new_message',
      data: {
        conversation_id: id,
        campaign_id: conversation.campaign_id || undefined,
        user_id: senderId,
        sender_name: senderName,
        preview,
        message_id: message.message_id,
        context_type: conversation.context_type,
      },
      overrides: {
        title: waiting > 1 ? `${waiting} new messages from ${senderName}` : `New message from ${senderName}`,
        message: preview,
        action_url: `/messages?c=${id}`,
        channels: email ? ['in_app', 'email'] : ['in_app'],
        replaces: { 'data.custom_data.conversation_id': id },
      },
    });
  }

  /** Send something to a person's open pages, if they have any. */
  static push(userId, type, data) {
    try {
      wsNotificationService.notifyUser(String(userId), { type, data });
    } catch (err) {
      winstonLogger.warn('Live message not pushed', { type, error: err.message });
    }
  }

  /**
   * List a user's conversations.
   *
   * @param {Object} params
   * @param {string} params.userId
   * @param {number} [params.page=1]
   * @param {number} [params.limit=25]
   * @param {string} [params.contextType]
   * @param {boolean} [params.unreadOnly=false]
   * @param {boolean} [params.archived=false]
   * @returns {Promise<{ conversations: Array, pagination: Object }>}
   */
  static async listConversations({
    userId,
    page = 1,
    limit = 25,
    contextType,
    unreadOnly = false,
    archived = false,
  }) {
    const query = {
      participants: userId,
      // Exclude threads the user has soft-deleted (unless re-activated)
      participant_state: {
        $elemMatch: { user_id: userId, deleted: { $ne: true }, archived: !!archived },
      },
    };

    // A conversation someone opened but never wrote in is only theirs to see.
    query.$or = [{ message_count: { $gt: 0 } }, { created_by: userId }];

    if (contextType) {
      query.context_type = contextType;
    }

    if (unreadOnly) {
      query.participant_state.$elemMatch.unread_count = { $gt: 0 };
    }

    const skip = (page - 1) * limit;

    const [conversations, total] = await Promise.all([
      Conversation.find(query)
        .sort({ 'last_message.sent_at': -1, updated_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('participants', PERSON)
        .populate('campaign_id', 'title')
        .lean(),
      Conversation.countDocuments(query),
    ]);

    const shaped = conversations.map((c) => this.shapeConversationForUser(c, userId));

    return {
      conversations: shaped,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + conversations.length < total,
      },
    };
  }

  /**
   * Shape a lean conversation into a per-user view (extract my unread count,
   * the other participant, etc.).
   * @private
   */
  static shapeConversationForUser(conversation, userId) {
    const myState =
      (conversation.participant_state || []).find(
        (s) => s.user_id.toString() === userId.toString()
      ) || {};

    const other =
      (conversation.participants || []).find(
        (p) => (p._id || p).toString() !== userId.toString()
      ) || null;

    const cleared = myState.cleared_at && conversation.last_message?.sent_at <= myState.cleared_at;
    const gone = !other || !!(other.blocked || other.deleted_at);
    const blockedBy = (conversation.participant_state || []).filter((s) => s.has_blocked).map((s) => String(s.user_id));

    return {
      id: conversation._id,
      conversation_id: conversation.conversation_id,
      context_type: conversation.context_type,
      campaign: conversation.campaign_id || null,
      subject: conversation.subject,
      status: conversation.status,
      other_participant: other && {
        _id: other._id || other,
        display_name: other.deleted_at ? 'Closed account' : other.display_name,
        avatar_url: other.deleted_at ? null : other.avatar_url,
        role: other.role,
      },
      /** Their account is closed or suspended, so nothing can be sent. */
      unavailable: gone,
      last_message: cleared ? null : conversation.last_message,
      message_count: conversation.message_count,
      unread_count: myState.unread_count || 0,
      archived: !!myState.archived,
      muted: !!myState.muted,
      is_blocked: blockedBy.length > 0,
      blocked_by_me: blockedBy.includes(String(userId)),
      created_at: conversation.created_at,
      updated_at: conversation.updated_at,
    };
  }

  /**
   * Fetch a single conversation a user participates in.
   * @returns {Promise<Object>} Mongoose document
   */
  static async getConversationForUser(conversationId, userId) {
    const query = mongoose.isValidObjectId(conversationId)
      ? { $or: [{ _id: conversationId }, { conversation_id: conversationId }] }
      : { conversation_id: conversationId };

    const conversation = await Conversation.findOne(query);

    if (!conversation) {
      throw new MessagingError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND');
    }

    if (!conversation.isParticipant(userId)) {
      throw new MessagingError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND');
    }

    return conversation;
  }

  /**
   * List messages within a conversation (newest first), excluding messages the
   * user has hidden for themselves.
   *
   * @param {Object} params
   * @param {Object} params.conversation - Conversation document
   * @param {string} params.userId
   * @param {number} [params.page=1]
   * @param {number} [params.limit=50]
   * @param {Date}   [params.before]
   * @returns {Promise<{ messages: Array, pagination: Object }>}
   */
  static async listMessages({ conversation, userId, page = 1, limit = 50, before }) {
    const query = {
      conversation_id: conversation._id,
      is_deleted: false,
      deleted_for: { $ne: userId },
    };

    const cleared = conversation.getParticipantState(userId)?.cleared_at;
    if (before || cleared) {
      query.created_at = { ...(before && { $lt: new Date(before) }), ...(cleared && { $gt: cleared }) };
    }

    const skip = (page - 1) * limit;

    const [messages, total] = await Promise.all([
      Message.find(query)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Message.countDocuments(query),
    ]);

    return {
      messages,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + messages.length < total,
      },
    };
  }

  /**
   * Mark everything in a conversation as read, along with the notices about it.
   */
  static async markConversationRead(conversation, userId) {
    const now = new Date();
    const [, result] = await Promise.all([
      this.setState(conversation, userId, { unread_count: 0, last_read_at: now }),
      Message.updateMany(
        { conversation_id: conversation._id, recipient_id: userId, read: false },
        { $set: { read: true, read_at: now } }
      ),
      Notification.updateMany(
        { user_id: userId, type: 'new_message', read: false, 'data.custom_data.conversation_id': conversation.conversation_id },
        { $set: { read: true, read_at: now } }
      ),
    ]);

    const other = conversation.getOtherParticipant(userId);
    if (other && result.modifiedCount) {
      this.push(other, 'messages_read', {
        conversation_id: conversation.conversation_id,
        read_by: userId,
        read_at: now.toISOString(),
      });
    }

    return { marked: result.modifiedCount || 0 };
  }

  /** The message, if it's this person's own to change. */
  static async ownMessage(messageId, userId) {
    const message = await this.findMessage(messageId);
    const conversation = await Conversation.findById(message.conversation_id);
    if (!conversation?.isParticipant(userId)) {
      throw new MessagingError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }
    return { message, conversation, mine: String(message.sender_id) === String(userId) && !message.is_system };
  }

  static async editMessage({ messageId, userId, body }) {
    const { message, conversation, mine } = await this.ownMessage(messageId, userId);
    if (!mine) throw new MessagingError('You can only edit your own messages', 403, 'NOT_MESSAGE_OWNER');
    if (message.is_deleted) throw new MessagingError('That message was deleted', 400, 'MESSAGE_DELETED');
    await this.refuseIfBlocked(userId, message.recipient_id);

    message.body = body;
    message.edited = true;
    message.edited_at = new Date();
    await message.save();
    await this.refreshPreview(conversation);
    this.push(message.recipient_id, 'message_changed', {
      conversation_id: conversation.conversation_id,
      message_id: message.message_id,
      body,
      edited: true,
    });

    return message.toObject();
  }

  /**
   * Delete a message, for this person only or (their own) for everyone.
   */
  static async deleteMessage({ messageId, userId, forEveryone = false }) {
    const { message, conversation, mine } = await this.ownMessage(messageId, userId);

    if (!forEveryone) {
      await Message.updateOne({ _id: message._id }, { $addToSet: { deleted_for: userId } });
      return { deleted: true, scope: 'self' };
    }
    if (!mine) throw new MessagingError('You can only delete your own messages for everyone', 403, 'NOT_MESSAGE_OWNER');

    // Whoever flips the flag does the rest, so a double tap can't count twice.
    const was = await Message.findOneAndUpdate(
      { _id: message._id, is_deleted: false },
      { $set: { is_deleted: true, deleted_at: new Date(), body: '', attachments: [] } }
    );
    if (was) {
      await Promise.all([
        this.refreshPreview(conversation),
        !was.read &&
          Conversation.updateOne(
            { _id: conversation._id, participant_state: { $elemMatch: { user_id: was.recipient_id, unread_count: { $gt: 0 } } } },
            { $inc: { 'participant_state.$.unread_count': -1 } },
            { timestamps: false }
          ),
        Notification.deleteMany({ user_id: was.recipient_id, type: 'new_message', 'data.custom_data.message_id': was.message_id }),
      ]);
      this.push(was.recipient_id, 'message_changed', {
        conversation_id: conversation.conversation_id,
        message_id: was.message_id,
        deleted: true,
      });
      const { deleteFromCloudinary } = require('../utils/cloudinaryUpload');
      was.attachments.map((a) => publicIdOf(a.url)).filter(Boolean).forEach((id) => deleteFromCloudinary(id).catch(() => {}));
    }
    return { deleted: true, scope: 'everyone' };
  }

  /** The list shows the newest message that still exists. */
  static async refreshPreview(conversation) {
    const last = await Message.findOne({ conversation_id: conversation._id, is_deleted: false }).sort({ created_at: -1 }).lean();
    await Conversation.updateOne(
      { _id: conversation._id },
      {
        $set: {
          last_message: last
            ? { body: last.body.slice(0, 200), sender_id: last.sender_id, sent_at: last.created_at, is_system: last.is_system }
            : { body: null, sender_id: null, sent_at: null, is_system: false },
        },
      },
      { timestamps: false }
    );
  }

  /**
   * Resolve a message by Mongo _id or message_id.
   * @private
   */
  static async findMessage(messageId) {
    const query = mongoose.isValidObjectId(messageId)
      ? { $or: [{ _id: messageId }, { message_id: messageId }] }
      : { message_id: messageId };
    const message = await Message.findOne(query);
    if (!message) {
      throw new MessagingError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }
    return message;
  }

  /** Turn one of a person's own switches on or off (archived, muted). */
  static async setParticipantFlag(conversation, userId, flag, value) {
    await this.setState(conversation, userId, { [flag]: value });
    return { [flag]: value };
  }

  /** Block or unblock the other person, in every conversation the two share. */
  static async setBlock(conversation, userId, blocked) {
    const pair = { participants: { $all: conversation.participants } };
    await Conversation.updateMany(
      pair,
      { $set: { 'participant_state.$[me].has_blocked': blocked } },
      { arrayFilters: [{ 'me.user_id': conversation.getParticipantState(userId)?.user_id }], timestamps: false }
    );
    const shut = blocked || !!(await Conversation.exists({ ...pair, 'participant_state.has_blocked': true }));
    await Conversation.updateMany(pair, { $set: { status: shut ? 'blocked' : 'active' } }, { timestamps: false });
    return { blocked, conversation_status: shut ? 'blocked' : 'active' };
  }

  /** Remove a conversation from this person's list. What came before stays gone if it starts again. */
  static async deleteConversationForUser(conversation, userId) {
    const now = new Date();
    await Promise.all([
      this.setState(conversation, userId, { deleted: true, deleted_at: now, cleared_at: now, unread_count: 0 }),
      Notification.updateMany(
        { user_id: userId, type: 'new_message', read: false, 'data.custom_data.conversation_id': conversation.conversation_id },
        { $set: { read: true, read_at: now } }
      ),
    ]);
    return { deleted: true };
  }

  /**
   * Total unread message count across all of a user's active conversations.
   * @param {string} userId
   * @returns {Promise<number>}
   */
  static async getTotalUnreadCount(userId) {
    const result = await Conversation.aggregate([
      { $match: { participants: new mongoose.Types.ObjectId(userId) } },
      { $unwind: '$participant_state' },
      {
        $match: {
          'participant_state.user_id': new mongoose.Types.ObjectId(userId),
          'participant_state.deleted': { $ne: true },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$participant_state.unread_count' },
        },
      },
    ]);

    return result.length ? result[0].total : 0;
  }
}

module.exports = MessagingService;
module.exports.MessagingError = MessagingError;
