/**
 * Authentication Middleware
 * Verifies JWT tokens and attaches user context to requests
 * 
 * Usage:
 * app.use('/api/protected', authMiddleware, routeHandler);
 */

const { extractTokenFromHeader } = require('../utils/jwt');
const { checkSession } = require('../utils/session');
const { logger } = require('../utils/logger');
const { resolveLocale } = require('./localeResolver');
const { LOCALE_COOKIE } = require('../config/i18n');

/**
 * Authentication middleware
 * Extracts JWT from Authorization header and verifies it
 * Attaches verified user data to req.user
 */
const authMiddleware = async (req, res, next) => {
  try {
    // Only the header counts. Browsers attach cookies by themselves, so taking
    // a login from one would let another website act as the person visiting it.
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      const error = new Error('Please log in to continue');
      error.statusCode = 401;
      error.code = 'MISSING_AUTH_CREDENTIALS';
      return next(error);
    }

    const token = extractTokenFromHeader(authHeader);

    if (!token) {
      logger.warn('❌ Auth Middleware: No valid token extracted', {
        path: req.path,
        method: req.method,
        ip: req.ip,
      });

      const error = new Error('Invalid or missing authentication token');
      error.statusCode = 401;
      error.code = 'INVALID_AUTH_TOKEN';
      return next(error);
    }

    // The signature, and that the account and this login are still good
    // (already checked once when the address passed through campaignGate)
    const { decoded, role } = req.checkedSession?.token === token ? req.checkedSession : await checkSession(token);

    // Attach user context to request
    req.user = {
      _id: decoded.userId,  // MongoDB uses _id
      id: decoded.userId,
      userId: decoded.userId,
      // What they are now, not what they were when they logged in
      role,
      roles: [role],
      type: decoded.type,
      iat: decoded.iat,
      exp: decoded.exp,
      // Optional — present only on tokens issued after the i18n rollout. Older
      // tokens omit it; the resolver below falls back to cookie/header.
      locale: decoded.locale,
    };

    // Re-resolve locale now that req.user exists so authed routes see the
    // user's stored preference. For legacy tokens without decoded.locale this
    // is identical to the global resolver's result.
    req.locale = resolveLocale({
      userLocale: req.user.locale,
      cookieLocale: req.cookies ? req.cookies[LOCALE_COOKIE] : null,
      acceptLanguage: req.headers ? req.headers['accept-language'] : null,
    });

    logger.debug('User authenticated', {
      userId: req.user.id,
      roles: req.user.roles,
      path: req.path,
    });

    next();
  } catch (error) {
    if (error.sessionRefused) return next(error);

    // Handle specific JWT errors
    if (error.name === 'TokenExpiredError') {
      logger.warn('❌ Auth Middleware: Token expired', {
        path: req.path,
        expiredAt: error.expiredAt,
        ip: req.ip,
      });

      const err = new Error('Authentication token has expired');
      err.statusCode = 401;
      err.code = 'TOKEN_EXPIRED';
      err.name = 'TokenExpiredError';
      return next(err);
    }

    if (error.name === 'JsonWebTokenError') {
      logger.warn('❌ Auth Middleware: Invalid token signature', {
        path: req.path,
        ip: req.ip,
        errorMessage: error.message,
      });

      const err = new Error('Authentication token is invalid');
      err.statusCode = 401;
      err.code = 'INVALID_TOKEN';
      err.name = 'JsonWebTokenError';
      return next(err);
    }

    if (error.name === 'TokenMissingError') {
      logger.warn('❌ Auth Middleware: Token missing', {
        path: req.path,
        ip: req.ip,
      });

      const err = new Error('Authentication token is missing');
      err.statusCode = 401;
      err.code = 'TOKEN_MISSING';
      return next(err);
    }

    // Anything else is our problem, not theirs: a 401 here would log everyone
    // out whenever the database is briefly out of reach.
    logger.error('Could not check a login', { message: error.message, path: req.path, stack: error.stack });
    const err = new Error('We couldn’t check your login just now. Please try again');
    err.statusCode = 503;
    err.code = 'AUTH_CHECK_FAILED';
    next(err);
  }
};

/**
 * Optional authentication middleware
 * Attempts to verify token but doesn't fail if missing
 * Useful for endpoints that work with or without authentication
 */
const optionalAuthMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      // No token provided - continue as anonymous
      return next();
    }

    const token = extractTokenFromHeader(authHeader);

    if (!token) {
      // Invalid format but we don't fail - continue as anonymous
      return next();
    }

    const { decoded, role } = await checkSession(token);
    req.checkedSession = { token, decoded, role };

    req.user = {
      _id: decoded.userId,
      id: decoded.userId,
      userId: decoded.userId,
      role,
      roles: [role],
      type: decoded.type,
      iat: decoded.iat,
      exp: decoded.exp,
    };

    logger.debug('Optional user authenticated', {
      userId: req.user.id,
      roles: req.user.roles,
    });

    next();
  } catch (error) {
    // Token verification failed but we don't require it
    // Log for debugging but continue request
    logger.debug('Optional auth verification failed', {
      message: error.message,
      path: req.path,
    });

    next();
  }
};

/**
 * Authorization middleware factory
 * Checks if user has required roles
 * Must be used after authMiddleware
 * 
 * @param {string[]} requiredRoles - Array of required roles (user must have at least one)
 * @returns {function} Express middleware
 */
const authorize = (...roles) => {
  // Works as authorize('admin'), authorize('admin', 'creator') or authorize(['admin'])
  const requiredRoles = roles.flat().filter(Boolean);
  return (req, res, next) => {
    try {
      // Ensure user is authenticated (should be set by authMiddleware)
      if (!req.user) {
        const error = new Error('User not authenticated');
        error.statusCode = 401;
        error.code = 'NOT_AUTHENTICATED';
        return next(error);
      }

      // If no roles required, continue
      if (!requiredRoles || requiredRoles.length === 0) {
        return next();
      }

      // Get user's roles (default to empty array if not present)
      const userRoles = req.user.roles || [];

      // Check if user has at least one required role
      const hasRequiredRole = requiredRoles.some(role => userRoles.includes(role));

      if (!hasRequiredRole) {
        logger.warn('User lacks required roles', {
          userId: req.user.id,
          requiredRoles,
          userRoles,
          path: req.path,
        });

        const error = new Error(`User lacks required roles. Required: ${requiredRoles.join(', ')}`);
        error.statusCode = 403;
        error.code = 'INSUFFICIENT_PERMISSIONS';
        return next(error);
      }

      logger.debug('Authorization check passed', {
        userId: req.user.id,
        userRoles,
        path: req.path,
      });

      next();
    } catch (error) {
      logger.error('Authorization middleware error', {
        message: error.message,
        path: req.path,
      });

      const err = new Error('Authorization failed');
      err.statusCode = 500;
      err.code = 'AUTH_CHECK_FAILED';
      next(err);
    }
  };
};

/**
 * Alias for authenticate middleware
 * Kept for backward compatibility with code that uses authMiddleware as a function
 */
const authenticate = authMiddleware;

/**
 * Alias for authorize middleware
 * Used in routes like authorizeRoles('admin')
 */
const authorizeRoles = authorize;

/**
 * Combined middleware: Requires authentication AND admin role
 * Usage: router.post('/admin/path', requireAdmin, controller.method)
 */
const requireAdmin = [authenticate, authorize(['admin'])];

module.exports = {
  authMiddleware,
  optionalAuthMiddleware,
  authorize,
  authorizeRoles,
  authenticate,
  requireAdmin,
};
