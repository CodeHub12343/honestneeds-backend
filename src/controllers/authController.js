/**
 * Authentication Controller
 * Handles auth-related HTTP requests
 */

const crypto = require('crypto');
const userService = require('../services/userService');
const { logger } = require('../utils/logger');
const { generateToken, extractTokenFromHeader } = require('../utils/jwt');
// hashPassword is intentionally not imported: every write to password_hash
// goes through the User pre-save hook, which does the hashing.
const { emailReady, sendPasswordResetEmail } = require('../utils/emailService');
const { validatePasswordResetRequest, validatePasswordReset } = require('../utils/validation');
const { checkSession, endSession } = require('../utils/session');
const siteUrl = require('../utils/siteUrl');

/**
 * POST /auth/register
 * Register new user
 */
const register = async (req, res, next) => {
  try {
    const { email, password, displayName, firstName, lastName, username } = req.body;

    const result = await userService.register({
      email,
      password,
      displayName,
      firstName,
      lastName,
      username,
      siteUrl: siteUrl(req.headers.origin),
    });

    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      data: {
        user: result.user,
        token: result.accessToken,
        refreshToken: result.refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/login
 * Login user
 */
const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const result = await userService.login({
      email,
      password,
    });

    res.status(200).json({
      success: true,
      message: 'User logged in successfully',
      data: {
        user: result.user,
        token: result.accessToken,
        refreshToken: result.refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/refresh
 * Refresh access token using refresh token
 */
const refreshAccessToken = async (req, res, next) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      const error = new Error('Refresh token is required');
      error.statusCode = 400;
      error.code = 'MISSING_REFRESH_TOKEN';
      throw error;
    }

    // Also refuses a login that was ended, or an account that is closed or
    // suspended. A bad or old token is a client problem (401), not a fault here.
    let session;
    try {
      session = await checkSession(refreshToken, 'refresh');
    } catch (refused) {
      if (!refused.sessionRefused && !['TokenExpiredError', 'JsonWebTokenError'].includes(refused.name)) throw refused;
      const expired = refused.name === 'TokenExpiredError';
      refused.statusCode = 401;
      refused.code = refused.code || (expired ? 'REFRESH_TOKEN_EXPIRED' : 'INVALID_REFRESH_TOKEN');
      throw refused;
    }
    const { decoded, role } = session;

    // Generate new access token (lifetime comes from JWT_EXPIRY env default)
    const newAccessToken = generateToken(decoded.userId, [role]);

    logger.info('Access token refreshed', {
      userId: decoded.userId,
    });

    res.status(200).json({
      success: true,
      message: 'Access token refreshed successfully',
      data: {
        accessToken: newAccessToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /auth/me
 * Get current user profile
 */
const getCurrentUser = async (req, res, next) => {
  try {
    if (!req.user) {
      const error = new Error('User not authenticated');
      error.statusCode = 401;
      error.code = 'NOT_AUTHENTICATED';
      throw error;
    }

    const result = await userService.getUserById(req.user.id);

    logger.debug('Get current user endpoint called', {
      userId: req.user.id,
    });

    res.status(200).json({
      success: true,
      message: 'Current user retrieved successfully',
      data: {
        user: result.user,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /auth/profile
 * Update user profile
 */
const updateProfile = async (req, res, next) => {
  try {
    if (!req.user) {
      const error = new Error('User not authenticated');
      error.statusCode = 401;
      error.code = 'NOT_AUTHENTICATED';
      throw error;
    }

    const result = await userService.updateProfile(req.user.id, req.body);

    logger.info('User profile updated via endpoint', {
      userId: req.user.id,
    });

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      data: {
        user: result.user,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/change-password
 * Change user password
 */
const changePassword = async (req, res, next) => {
  try {
    if (!req.user) {
      const error = new Error('User not authenticated');
      error.statusCode = 401;
      error.code = 'NOT_AUTHENTICATED';
      throw error;
    }

    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      const error = new Error('Current password and new password are required');
      error.statusCode = 400;
      error.code = 'MISSING_PASSWORD_FIELDS';
      throw error;
    }

    const result = await userService.changePassword(
      req.user.id,
      currentPassword,
      newPassword
    );

    logger.info('User password changed via endpoint', {
      userId: req.user.id,
    });

    // Every other device is logged out; this one carries on with these
    res.status(200).json({
      success: true,
      message: result.message,
      data: { token: result.accessToken, refreshToken: result.refreshToken },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /auth/account
 * Delete user account (soft delete)
 */
const deleteAccount = async (req, res, next) => {
  try {
    if (!req.user) {
      const error = new Error('User not authenticated');
      error.statusCode = 401;
      error.code = 'NOT_AUTHENTICATED';
      throw error;
    }

    const result = await userService.deleteAccount(req.user.id, req.body || {});

    logger.info('User account deleted via endpoint', {
      userId: req.user.id,
    });

    res.status(200).json({
      success: true,
      message: result.message,
      data: { campaigns_paused: result.campaigns_paused },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/logout
 * Ends this login. Body: { refreshToken } so that one stops working too.
 */
const logout = async (req, res, next) => {
  try {
    // Works even if the login has already run out: leaving must never fail
    const access = extractTokenFromHeader(req.headers.authorization);
    const refresh = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : null;
    await Promise.all([access, refresh].filter(Boolean).map((token) => endSession(token)));

    res.status(200).json({
      success: true,
      message: 'Logged out successfully',
      data: {
        loggedOut: true,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/request-password-reset
 * Request password reset email
 * Generates reset token and sends email with reset link
 */
const requestPasswordReset = async (req, res, next) => {
  try {
    // Validate input
    const validation = validatePasswordResetRequest(req.body);
    if (!validation.success) {
      const error = new Error('Validation failed');
      error.statusCode = 400;
      error.code = 'VALIDATION_FAILED';
      error.details = validation.errors;
      throw error;
    }

    if (!(await emailReady())) {
      throw Object.assign(new Error('We can’t send emails yet, so passwords can’t be reset. Please contact us'), {
        statusCode: 503,
        code: 'EMAIL_NOT_CONFIGURED',
      });
    }

    const { email, resetUrl } = validation.data;
    const User = require('../models/User');
    const user = await User.findOne({ email, deleted_at: null, blocked: { $ne: true } });

    // The same answer whether or not there's an account, so nobody can use this
    // to find out who is a member. It's sent before the email for that reason too.
    res.status(200).json({
      success: true,
      message: 'If there’s an account with that email, a link is on its way. It works for 24 hours.',
    });
    if (!user) return;

    // Only a hash is stored, so the database never holds a working link
    const resetToken = crypto.randomBytes(32).toString('hex');
    user.password_reset_token = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.password_reset_expires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    try {
      await user.save();
      await sendPasswordResetEmail(email, resetToken, siteUrl(resetUrl));
      logger.info('Password reset email sent', { userId: user._id });
    } catch (emailError) {
      // The reason goes in the MESSAGE: the console logger doesn't show metadata
      logger.error(`Failed to send password reset email [${emailError.code || 'NO_CODE'}]: ${emailError.message}`, { userId: user._id });
    }
  } catch (error) {
    if (res.headersSent) return logger.error(`Password reset request failed: ${error.message}`);
    next(error);
  }
};

/**
 * GET /auth/verify-reset-token/:token
 * Verify password reset token is valid and not expired
 */
const verifyResetToken = async (req, res, next) => {
  try {
    const { token } = req.params;

    if (!token || !token.trim()) {
      const error = new Error('Reset token is required');
      error.statusCode = 400;
      error.code = 'INVALID_INPUT';
      throw error;
    }

    // Hash the provided token to match database
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    // Find user with valid reset token
    const User = require('../models/User');
    const user = await User.findOne({
      password_reset_token: hashedToken,
      deleted_at: null,
      blocked: { $ne: true },
      password_reset_expires: { $gt: new Date() },
    });

    if (!user) {
      const error = new Error('Reset token is invalid or expired');
      error.statusCode = 400;
      error.code = 'INVALID_TOKEN';
      throw error;
    }

    res.status(200).json({
      success: true,
      message: 'Reset token is valid',
      data: {
        valid: true,
        email: user.email,
        expiresAt: user.password_reset_expires,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/reset-password
 * Reset user password using reset token
 */
const resetPassword = async (req, res, next) => {
  try {
    // Validate input
    const validation = validatePasswordReset(req.body);
    if (!validation.success) {
      const error = new Error('Validation failed');
      error.statusCode = 400;
      error.code = 'VALIDATION_FAILED';
      error.details = validation.errors;
      throw error;
    }

    const { token, password } = validation.data;

    // Hash the provided token to match database
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    // Find user with valid reset token
    const User = require('../models/User');
    const user = await User.findOne({
      password_reset_token: hashedToken,
      deleted_at: null,
      blocked: { $ne: true },
      password_reset_expires: { $gt: new Date() },
    });

    if (!user) {
      const error = new Error('Reset token is invalid or expired. Please request a new password reset.');
      error.statusCode = 400;
      error.code = 'INVALID_TOKEN';
      throw error;
    }

    // Assign the PLAINTEXT password. The User pre-save hook hashes
    // password_hash whenever it is modified, so hashing here too stored
    // bcrypt(bcrypt(password)) — which no login could ever match, leaving the
    // user locked out by the very reset that was meant to let them back in.
    // register() and changePassword() both assign plaintext for this reason.
    user.password_hash = password;
    user.password_reset_token = null;
    user.password_reset_expires = null;
    await user.save();

    logger.info('User password reset successfully', {
      userId: user._id,
    });

    res.status(200).json({
      success: true,
      message: 'Password reset successfully. You can now login with your new password.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/check-email
 * Check if email exists
 * Used by frontend for email availability check during registration
 */
const checkEmailExists = async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email) {
      const error = new Error('Email is required');
      error.statusCode = 400;
      error.code = 'MISSING_EMAIL';
      throw error;
    }

    const result = await userService.checkEmailExists(email);

    res.status(200).json({
      success: true,
      data: {
        exists: result,
        email: email.toLowerCase(),
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  register,
  login,
  refreshAccessToken,
  getCurrentUser,
  updateProfile,
  changePassword,
  deleteAccount,
  logout,
  requestPasswordReset,
  verifyResetToken,
  resetPassword,
  checkEmailExists,
};
