/**
 * User Service
 * Handles user registration, login, and profile management
 */

const User = require('../models/User');
const { logger } = require('../utils/logger');
const { generateToken, generateRefreshToken } = require('../utils/jwt');
const { validateRegistration, validateLogin, validatePasswordStrength } = require('../utils/validation');
const { verifyPassword } = require('../utils/passwordUtils');
const { pauseCampaignsOf } = require('./accountClosure');

// A real hash of a random password that nobody has
const NOBODY = require('bcryptjs').hashSync(require('crypto').randomBytes(24).toString('hex'), 10);

const fail = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

/**
 * Register new user
 * @param {object} userData - User registration data
 * @param {string} userData.email - User email
 * @param {string} userData.password - Plain text password
 * @param {string} userData.displayName - Display name
 * @returns {Promise<object>} User object with tokens
 * @throws {Error} If registration fails
 */
const register = async (userData) => {
  try {
    // Validate input
    const validation = validateRegistration(userData);

    if (!validation.success) {
      const error = new Error('Validation failed');
      error.statusCode = 422;
      error.code = 'VALIDATION_ERROR';
      error.details = validation.errors;
      throw error;
    }

    const { email, password, displayName, firstName, lastName, username } = validation.data;

    // Check if user already exists
    const existingUser = await User.findOne({ email }).select('deleted_at').lean();
    if (existingUser?.deleted_at) {
      throw fail('An account with this email was closed. Contact us and we can open it again', 409, 'ACCOUNT_CLOSED');
    }

    if (existingUser) {
      logger.warn('Registration attempt with existing email', { email });

      const error = new Error('A user with this email already exists');
      error.statusCode = 409;
      error.code = 'EMAIL_EXISTS';
      throw error;
    }

    // If a username was supplied, ensure it's available before creating.
    if (username) {
      const available = await User.isUsernameAvailable(username);
      if (!available) {
        const error = new Error('That username is already taken');
        error.statusCode = 409;
        error.code = 'USERNAME_EXISTS';
        throw error;
      }
    }

    // Create new user
    const newUser = new User({
      email,
      password_hash: password, // Will be hashed in pre-save hook
      display_name: displayName,
      first_name: firstName || null,
      last_name: lastName || null,
      username: username || null,
      role: 'creator', // Default role - users can create campaigns by default
      // Lets them use the site straight away. The "email verified" badge is
      // separate: it's earned by opening the link we email.
      verified: true,
    });
    newUser.recomputeProfileCompletion();

    // Save user (password will be hashed automatically)
    await newUser.save();

    // They can carry on without waiting for the email, or for it to be set up.
    require('./VerificationService')
      .sendEmailLink(newUser._id, userData.siteUrl)
      .catch((error) => logger.warn('Could not send the email check at sign-up', { userId: newUser._id, code: error.code }));

    logger.info('User registered successfully', {
      userId: newUser._id,
      email,
    });

    // Generate tokens (access token lifetime comes from JWT_EXPIRY env default)
    const accessToken = generateToken(
      newUser._id.toString(),
      [newUser.role]
    );

    const refreshToken = generateRefreshToken(newUser._id.toString());

    // Return user with tokens (excluding sensitive fields)
    return {
      success: true,
      user: {
        id: newUser._id,
        email: newUser.email,
        displayName: newUser.display_name,
        username: newUser.username,
        firstName: newUser.first_name,
        lastName: newUser.last_name,
        role: newUser.role,
        verified: newUser.verified,
        profileCompletion: newUser.profile_completion,
        createdAt: newUser.created_at,
      },
      accessToken,
      refreshToken,
    };
  } catch (error) {
    logger.error('User registration failed:', {
      message: error.message,
      code: error.code,
    });

    throw error;
  }
};

/**
 * Login user
 * @param {object} credentials - Login credentials
 * @param {string} credentials.email - User email
 * @param {string} credentials.password - Plain text password
 * @returns {Promise<object>} User object with tokens
 * @throws {Error} If login fails
 */
const login = async (credentials) => {
  try {
    // Validate input
    const validation = validateLogin(credentials);

    if (!validation.success) {
      const error = new Error('Validation failed');
      error.statusCode = 422;
      error.code = 'VALIDATION_ERROR';
      error.details = validation.errors;
      throw error;
    }

    const { email, password } = validation.data;

    // Find user by email
    const user = await User.findOne({ email });

    if (!user) {
      // Take as long as a real check, so timing doesn't show who has an account
      await verifyPassword(password, NOBODY).catch(() => {});
      logger.warn('Login attempt with an unknown email');

      const error = new Error('Invalid email or password');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    // Verify password
    const isPasswordValid = await user.comparePassword(password);

    if (!isPasswordValid) {
      logger.warn('Login attempt with invalid password', { userId: user._id });

      const error = new Error('Invalid email or password');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    // Only said to someone who knows the password
    if (user.deleted_at) throw fail('This account is closed. Contact us if you’d like it back', 403, 'ACCOUNT_CLOSED');
    if (user.blocked) throw fail('This account has been suspended. Contact us if you think that’s a mistake', 403, 'ACCOUNT_BLOCKED');

    // Update last login
    await user.updateLastLogin();

    // Best-effort daily-login XP (idempotent per day; never blocks login).
    require('./GamificationService')
      .awardDailyLogin(user._id)
      .catch(() => {});

    logger.info('User logged in successfully', {
      userId: user._id,
      email,
    });

    // Generate tokens (access token lifetime comes from JWT_EXPIRY env default)
    const accessToken = generateToken(
      user._id.toString(),
      [user.role]
    );

    const refreshToken = generateRefreshToken(user._id.toString());

    // Return user with tokens
    return {
      success: true,
      user: {
        id: user._id,
        email: user.email,
        displayName: user.display_name,
        role: user.role,
        verified: user.verified,
        lastLogin: user.last_login,
        loginCount: user.login_count,
      },
      accessToken,
      refreshToken,
    };
  } catch (error) {
    logger.error('User login failed:', {
      message: error.message,
      code: error.code,
    });

    throw error;
  }
};

/**
 * Get user by ID
 * @param {string} userId - User ID
 * @returns {Promise<object>} User object
 * @throws {Error} If user not found
 */
const getUserById = async (userId) => {
  try {
    const user = await User.findOne({
      _id: userId,
      deleted_at: null,
    });

    if (!user) {
      const error = new Error('User not found');
      error.statusCode = 404;
      error.code = 'USER_NOT_FOUND';
      throw error;
    }

    return {
      success: true,
      user: user.toJSON(),
    };
  } catch (error) {
    logger.error('Get user failed:', {
      userId,
      message: error.message,
    });

    throw error;
  }
};

/**
 * Update a profile, by the same rules as the profile page.
 * @param {string} userId
 * @param {object} updates
 */
const updateProfile = async (userId, updates = {}) => {
  const { display_name, bio, location } = updates;
  const user = await require('./ProfileService').updateProfile(userId, { display_name, bio, location });
  return { success: true, user };
};

/**
 * Change user password
 * @param {string} userId - User ID
 * @param {string} currentPassword - Current password
 * @param {string} newPassword - New password
 * @returns {Promise<object>} Success message
 * @throws {Error} If change fails
 */
const changePassword = async (userId, currentPassword, newPassword) => {
  try {
    const user = await User.findById(userId);
    if (!user || user.deleted_at) throw fail('User not found', 404, 'USER_NOT_FOUND');

    // 400, not 401: they are logged in, they just mistyped
    if (!(await user.comparePassword(String(currentPassword)))) {
      throw fail('That isn’t your current password', 400, 'INVALID_CURRENT_PASSWORD');
    }
    const strength = validatePasswordStrength(newPassword);
    if (!strength.isValid) throw fail(strength.errors[0], 400, 'WEAK_PASSWORD');
    if (newPassword.length > 128) throw fail('Use 128 characters or fewer', 400, 'PASSWORD_TOO_LONG');
    if (newPassword === currentPassword) throw fail('Choose a password you aren’t using now', 400, 'PASSWORD_SAME_AS_CURRENT');

    // The save hook hashes it and ends every login, so this device gets a new one
    user.password_hash = newPassword;
    user.password_reset_token = null;
    user.password_reset_expires = null;
    await user.save();

    logger.info('User password changed', { userId });

    return {
      success: true,
      message: 'Password changed successfully',
      accessToken: generateToken(user._id.toString(), [user.role]),
      refreshToken: generateRefreshToken(user._id.toString()),
    };
  } catch (error) {
    logger.error('Change password failed:', {
      userId,
      message: error.message,
    });

    throw error;
  }
};

/**
 * Close someone's own account. It can be opened again by staff.
 * @param {string} userId
 * @param {{password: string, reason?: string}} asked
 */
const deleteAccount = async (userId, { password, reason } = {}) => {
  const user = await User.findById(userId);
  if (!user || user.deleted_at) throw fail('User not found', 404, 'USER_NOT_FOUND');
  if (!password) throw fail('Enter your password to close your account', 400, 'MISSING_PASSWORD');
  if (!(await user.comparePassword(String(password)))) throw fail('That isn’t your password', 400, 'INVALID_PASSWORD');
  if (user.role === 'admin') {
    throw fail('Staff accounts can’t be closed here. Ask another admin to change your role first', 403, 'CANNOT_DELETE_ADMIN');
  }

  user.deletion_reason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'Closed by the member';
  user.deleted_by = user._id;
  await user.softDelete();
  const paused = await pauseCampaignsOf(userId);
  logger.info('User account closed', { userId });

  return { success: true, message: 'Your account is closed', campaigns_paused: paused };
};

/**
 * Check if email exists
 * @param {string} email - Email to check
 * @returns {Promise<boolean>} True if email already exists
 */
const checkEmailExists = async (email) => {
  try {
    // Closed accounts count: their email can't be used to sign up again
    const user = await User.exists({ email: String(email).toLowerCase().trim() });

    return !!user;
  } catch (error) {
    logger.error('Error checking email existence:', {
      message: error.message,
    });
    throw error;
  }
};

module.exports = {
  register,
  login,
  getUserById,
  updateProfile,
  changePassword,
  deleteAccount,
  checkEmailExists,
};
