/**
 * CommunityFeedService — Facebook-style user posts + feed.
 *
 * - Every post and comment goes through AIModerationService. `blocked` is refused
 *   with a plain message; `flagged` is published and left in the staff review
 *   queue, where upholding the flag removes it (see AIModerationService.review).
 * - Media attach: `video_id` references MUST belong to a Video the author
 *   owns (prevents hotlinking someone else's video into another author's
 *   post). Image URLs are stored verbatim — they come from the user's
 *   earlier Cloudinary upload under a user-scoped folder.
 * - Delete: soft (status: 'removed'). We never cascade-delete the referenced
 *   Cloudinary assets — those are owned by the Video / avatar record.
 * - Feed cursor: `${created_at.ms}_${_id}` for stability under writes.
 */

const mongoose = require('mongoose');
const CommunityPost = require('../models/CommunityPost');
const CommunityPostLike = require('../models/CommunityPostLike');
const CommunityPostComment = require('../models/CommunityPostComment');
const Video = require('../models/Video');
const AIModerationService = require('./AIModerationService');
const AIModerationResult = require('../models/AIModerationResult');
const AuditLogger = require('./AuditLogger');
const NotificationDispatcher = require('./NotificationDispatcher');
const winstonLogger = require('../utils/winstonLogger');

const MAX_BODY = 5000;
const MAX_MEDIA = 10;

class CommunityPostError extends Error {
  constructor(message, statusCode = 400, code = 'COMMUNITY_POST_ERROR') {
    super(message);
    this.name = 'CommunityPostError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const notFound = (what) =>
  new CommunityPostError(
    `This ${what} is no longer here.`,
    404,
    what === 'post' ? 'COMMUNITY_POST_NOT_FOUND' : 'COMMUNITY_COMMENT_NOT_FOUND'
  );

function assertId(id, what) {
  if (typeof id !== 'string' && !(id instanceof mongoose.Types.ObjectId)) throw notFound(what);
  if (!mongoose.isObjectIdOrHexString(id)) throw notFound(what);
}

/** A page marker is `<ms>_<id>`. Anything else starts from the beginning. */
function readCursor(cursor) {
  const [ms, id] = String(cursor || '').split('_');
  const at = new Date(Number(ms));
  return Number(ms) > 0 && !Number.isNaN(at.getTime()) && mongoose.isObjectIdOrHexString(id) ? { at, id } : null;
}

/** A post people can see and answer. Community-only posts need a login. */
async function visiblePost(postId, viewerId) {
  assertId(postId, 'post');
  const post = await CommunityPost.findOne({ _id: postId, status: 'published' }).select('_id author_id visibility');
  if (!post || (post.visibility !== 'public' && !viewerId)) throw notFound('post');
  return post;
}

/** Refuses banned content. Returns the review record's id when staff should look. */
async function checkWords(content, targetType, userId) {
  let verdict = null;
  try {
    verdict = await AIModerationService.moderateText({ content, targetType, userId, persist: true });
  } catch (err) {
    // A broken checker must never stop people from posting.
    winstonLogger.warn('CommunityFeedService: moderation call failed, publishing anyway', { message: err.message });
  }
  if (verdict?.decision === 'blocked') {
    throw new CommunityPostError(
      'This goes against our community rules, so it wasn’t posted. Change the wording and try again.',
      422,
      'COMMUNITY_CONTENT_BLOCKED'
    );
  }
  return {
    flagged: verdict?.decision === 'flagged',
    score: typeof verdict?.risk_score === 'number' ? verdict.risk_score : null,
    terms: verdict?.flagged_terms || [],
    link: (id) =>
      verdict?.id
        ? AIModerationResult.updateOne({ _id: verdict.id }, { $set: { target_id: String(id) } }).catch(() => {})
        : null,
  };
}

async function validateAndNormaliseMedia(media, authorId) {
  const list = Array.isArray(media) ? media.slice(0, MAX_MEDIA) : [];
  const out = [];
  for (const m of list) {
    if (!m || !m.kind) continue;
    if (m.kind === 'image') {
      const url = typeof m.image_url === 'string' ? m.image_url.trim() : '';
      if (!/^https:\/\//i.test(url) || url.length > 2048) continue;
      out.push({ kind: 'image', image_url: url, video_id: null });
    } else if (m.kind === 'video') {
      if (!m.video_id || !mongoose.isObjectIdOrHexString(m.video_id)) continue;
      const v = await Video.findOne({ _id: m.video_id, owner_id: authorId }).select('_id status');
      if (!v) {
        throw new CommunityPostError(
          'You can only add your own videos.',
          403,
          'COMMUNITY_POST_FOREIGN_VIDEO'
        );
      }
      if (v.status !== 'published') {
        throw new CommunityPostError(
          'That video isn’t ready to share yet. Wait until it’s approved, then add it.',
          409,
          'COMMUNITY_POST_INVALID_VIDEO'
        );
      }
      out.push({ kind: 'video', image_url: null, video_id: v._id });
    }
  }
  return out;
}

class CommunityFeedService {
  static async createPost({ authorId, body, media = [], visibility = 'public', req = null }) {
    if (!body || typeof body !== 'string' || !body.trim()) {
      throw new CommunityPostError('Write something before you post.', 400, 'COMMUNITY_POST_EMPTY');
    }
    if (body.trim().length > MAX_BODY) {
      throw new CommunityPostError(`Keep your post under ${MAX_BODY.toLocaleString('en-US')} characters.`, 400, 'COMMUNITY_POST_TOO_LONG');
    }
    const safeBody = body.trim();
    const safeVisibility = visibility === 'public' ? 'public' : 'community';
    const normalisedMedia = await validateAndNormaliseMedia(media, authorId);

    const check = await checkWords(safeBody, 'community_post', authorId);

    const doc = await CommunityPost.create({
      author_id: authorId,
      body: safeBody,
      media: normalisedMedia,
      visibility: safeVisibility,
      status: 'published',
      moderation: {
        review_status: check.flagged ? 'flagged' : 'approved',
        ai_flags: check.terms,
        ai_risk_score: check.score,
      },
    });
    await check.link(doc._id);

    await AuditLogger.record({
      req,
      actor: { _id: authorId },
      action: 'community_post.created',
      entityType: 'CommunityPost',
      entityId: doc._id,
      metadata: { visibility: safeVisibility, flagged: check.flagged },
    });

    return doc;
  }

  static async listFeed({ cursor = null, limit = 20, viewerId = null } = {}) {
    const safeLimit = Math.min(Math.max(1, limit), 50);
    const from = readCursor(cursor);
    const filter = {
      status: 'published',
      // Signed-out viewers only see public posts; signed-in see public +
      // community. Followers-only visibility is a future wave.
      visibility: viewerId ? { $in: ['public', 'community'] } : 'public',
    };
    if (from) {
      filter.$or = [{ created_at: { $lt: from.at } }, { created_at: from.at, _id: { $lt: from.id } }];
    }
    const items = await CommunityPost.find(filter)
      .sort({ created_at: -1, _id: -1 })
      .limit(safeLimit + 1)
      .populate('author_id', 'display_name username avatar_url verified')
      .populate({ path: 'media.video_id', select: 'title hls_url mp4_url thumbnail_url duration_s status' })
      .lean();
    const page = items.slice(0, safeLimit);
    let nextCursor = null;
    if (items.length > safeLimit) {
      const last = page[page.length - 1];
      nextCursor = `${new Date(last.created_at).getTime()}_${String(last._id)}`;
    }
    // Which of these posts has the viewer liked? One batched query keeps the
    // feed response at O(1) extra reads per request regardless of page size.
    let likedSet = new Set();
    if (viewerId && page.length) {
      const likedRows = await CommunityPostLike.find({
        user_id: viewerId,
        post_id: { $in: page.map((p) => p._id) },
      })
        .select('post_id')
        .lean();
      likedSet = new Set(likedRows.map((r) => String(r.post_id)));
    }

    // Strip moderation from lean reads.
    const safe = page.map((p) => {
      // eslint-disable-next-line no-unused-vars
      const { moderation, ...rest } = p;
      // A video taken down since then would only show a broken player.
      rest.media = (rest.media || []).filter((m) => m.kind !== 'video' || m.video_id?.status === 'published');
      return { ...rest, liked_by_viewer: likedSet.has(String(p._id)) };
    });
    return { items: safe, next_cursor: nextCursor, limit: safeLimit };
  }

  /**
   * Toggle a like on a post. Returns the resulting state so the client can
   * reconcile without needing a second read. CommunityPost.like_count is the
   * authoritative counter and is kept in sync via a $inc.
   */
  static async toggleLike({ postId, userId, req = null }) {
    const post = await visiblePost(postId, userId);

    // Try to unlike first (delete returns deletedCount). If nothing was there,
    // insert the like. The unique index on (post_id, user_id) prevents double
    // likes from racing clients.
    const removed = await CommunityPostLike.deleteOne({ post_id: post._id, user_id: userId });
    if (removed.deletedCount > 0) {
      const updated = await CommunityPost.findOneAndUpdate(
        { _id: post._id, like_count: { $gt: 0 } },
        { $inc: { like_count: -1 } },
        { new: true }
      ).select('like_count');
      return { liked: false, like_count: updated?.like_count || 0 };
    }

    try {
      await CommunityPostLike.create({ post_id: post._id, user_id: userId });
    } catch (err) {
      if (err.code !== 11000) throw err;
      // The same person's other tap got here first, and has already been counted.
      const now = await CommunityPost.findById(post._id).select('like_count').lean();
      return { liked: true, like_count: now?.like_count || 1 };
    }
    const updated = await CommunityPost.findByIdAndUpdate(
      post._id,
      { $inc: { like_count: 1 } },
      { new: true }
    ).select('like_count');

    await AuditLogger.record({
      req,
      actor: { _id: userId },
      action: 'community_post.liked',
      entityType: 'CommunityPost',
      entityId: post._id,
    });

    return { liked: true, like_count: updated?.like_count || 1 };
  }

  static async listComments({ postId, cursor = null, limit = 30, viewerId = null }) {
    await visiblePost(postId, viewerId);
    const from = readCursor(cursor);
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const filter = { post_id: postId, status: 'published' };
    if (from) {
      filter.$or = [{ created_at: { $gt: from.at } }, { created_at: from.at, _id: { $gt: from.id } }];
    }
    const items = await CommunityPostComment.find(filter)
      .sort({ created_at: 1, _id: 1 })
      .limit(safeLimit + 1)
      .populate('author_id', 'display_name username avatar_url verified')
      .lean();
    const page = items.slice(0, safeLimit);
    let nextCursor = null;
    if (items.length > safeLimit) {
      const last = page[page.length - 1];
      nextCursor = `${new Date(last.created_at).getTime()}_${String(last._id)}`;
    }
    return { items: page, next_cursor: nextCursor, limit: safeLimit };
  }

  static async createComment({ postId, authorId, body, req = null }) {
    if (!body || typeof body !== 'string' || !body.trim()) {
      throw new CommunityPostError('Write a comment first.', 400, 'COMMUNITY_COMMENT_EMPTY');
    }
    if (body.trim().length > 1000) {
      throw new CommunityPostError('Keep your comment under 1,000 characters.', 400, 'COMMUNITY_COMMENT_TOO_LONG');
    }
    const post = await visiblePost(postId, authorId);
    const safeBody = body.trim();

    const check = await checkWords(safeBody, 'community_comment', authorId);

    const doc = await CommunityPostComment.create({
      post_id: post._id,
      author_id: authorId,
      body: safeBody,
      status: 'published',
    });
    await check.link(doc._id);
    await CommunityPost.updateOne({ _id: post._id }, { $inc: { comment_count: 1 } });

    await AuditLogger.record({
      req,
      actor: { _id: authorId },
      action: 'community_post.commented',
      entityType: 'CommunityPostComment',
      entityId: doc._id,
      metadata: { post_id: String(post._id), flagged: check.flagged },
    });

    const populated = await CommunityPostComment.findById(doc._id)
      .populate('author_id', 'display_name username avatar_url verified')
      .lean();

    if (String(post.author_id) !== String(authorId)) {
      const name = populated?.author_id?.display_name || 'Someone';
      NotificationDispatcher.notify({
        userId: post.author_id,
        type: 'post_comment_received',
        data: { actor_name: name, post_id: String(post._id), preview: safeBody.slice(0, 140) },
      });
    }
    return populated;
  }

  static async deleteComment({ commentId, actorId, isAdmin = false, req = null }) {
    assertId(commentId, 'comment');
    const guard = isAdmin
      ? { _id: commentId, status: 'published' }
      : { _id: commentId, author_id: actorId, status: 'published' };
    const updated = await CommunityPostComment.findOneAndUpdate(
      guard,
      { $set: { status: 'removed' } },
      { new: true }
    );
    if (!updated) {
      throw notFound('comment');
    }
    await CommunityPost.updateOne(
      { _id: updated.post_id, comment_count: { $gt: 0 } },
      { $inc: { comment_count: -1 } }
    );
    await AuditLogger.record({
      req,
      actor: { _id: actorId },
      action: isAdmin ? 'community_comment.admin_removed' : 'community_comment.author_removed',
      entityType: 'CommunityPostComment',
      entityId: updated._id,
    });
    return updated;
  }

  static async softDelete({ postId, actorId, isAdmin = false, req = null }) {
    assertId(postId, 'post');
    const guard = isAdmin
      ? { _id: postId, status: { $ne: 'removed' } }
      : { _id: postId, author_id: actorId, status: { $ne: 'removed' } };
    const updated = await CommunityPost.findOneAndUpdate(
      guard,
      { $set: { status: 'removed' } },
      { new: true }
    );
    if (!updated) {
      throw notFound('post');
    }
    await AuditLogger.record({
      req,
      actor: { _id: actorId },
      action: isAdmin ? 'community_post.admin_removed' : 'community_post.author_removed',
      entityType: 'CommunityPost',
      entityId: updated._id,
    });
    return updated;
  }
}

module.exports = CommunityFeedService;
module.exports.CommunityPostError = CommunityPostError;
