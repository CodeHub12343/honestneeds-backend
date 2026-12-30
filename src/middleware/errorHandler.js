const logger = require('../utils/winstonLogger');
const { isBadId } = require('./safeErrors');

/**
 * Global error handler middleware
 * Handles all types of errors including donation-specific errors
 * Must be the last middleware
 */
const errorHandler = (err, req, res, _next) => {
  // Log error with full context
  logger.error('Request error occurred', {
    message: err.message,
    errorCode: err.code || err.errorCode || 'UNKNOWN',
    statusCode: err.statusCode || 500,
    stack: err.stack,
    path: req.path,
    method: req.method,
    userId: req.user?.id,
    correlationId: req.correlationId,
  });

  // Default error response
  let statusCode = err.statusCode || 500;
  let errorCode = err.code || err.errorCode || 'INTERNAL_SERVER_ERROR';
  let errorMessage = err.message || 'An unexpected error occurred';
  let errorDetails = null;

  // ============================================================================
  // Error Type Mapping
  // ============================================================================

  // The request itself couldn't be read
  if (err.type === 'entity.too.large') {
    statusCode = 413;
    errorCode = 'TOO_LARGE';
    errorMessage = 'That’s too much to send at once. Shorten it and try again.';
  } else if (err.type === 'entity.parse.failed' || err.type === 'encoding.unsupported' || err instanceof URIError) {
    statusCode = 400;
    errorCode = 'BAD_INPUT';
    errorMessage = 'We couldn’t read that request. Check it and try again.';
  }
  // Zod Validation Errors
  else if (err.name === 'ZodError' && err.errors) {
    statusCode = 422;
    errorCode = 'VALIDATION_ERROR';
    errorMessage = 'Input validation failed';
    errorDetails = err.errors.map(e => ({
      field: e.path.join('.'),
      message: e.message
    }));
  }
  // Custom validation errors thrown by services (e.g. userService.register)
  // carry a `details` map of { field: message }; surface it so the client can
  // show which field failed instead of a generic error.
  else if (err.code === 'VALIDATION_ERROR' && err.details) {
    statusCode = 422;
    errorCode = 'VALIDATION_ERROR';
    const detailEntries = Object.entries(err.details);
    if (detailEntries.length > 0) {
      errorMessage = detailEntries[0][1];
      errorDetails = detailEntries.map(([field, message]) => ({ field, message }));
    }
  }
  // Joi Validation Errors
  else if (err.isJoi || err.name === 'ValidationError') {
    statusCode = 422;
    errorCode = 'VALIDATION_ERROR';
    // The database rules carry a sentence for each field; show the first one.
    const first = Object.values(err.errors || {})[0];
    errorMessage = (first?.name === 'ValidatorError' && first.message) || 'Check what you entered and try again.';
    if (err.details) {
      errorDetails = err.details.map(detail => ({
        field: detail.path.join('.'),
        message: detail.message
      }));
    }
  }
  // MongoDB Errors
  else if (err.name === 'MongoError' || err.name === 'MongoServerError') {
    if (err.code === 11000) {
      statusCode = 409;
      errorCode = 'DUPLICATE_KEY_ERROR';
      errorMessage = 'A unique constraint was violated';
    } else if (err.code === 13) {
      statusCode = 500;
      errorCode = 'DATABASE_ERROR';
      errorMessage = 'Permission denied for database operation';
    } else {
      statusCode = 500;
      errorCode = 'DATABASE_ERROR';
      errorMessage = 'Database operation failed';
    }
  }
  // A mistyped or cut-off id in the address
  else if (isBadId(err)) {
    statusCode = 404;
    errorCode = 'NOT_FOUND';
    errorMessage = 'We couldn’t find that. Check the link and try again.';
  }
  // JWT Authentication Errors
  else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    errorCode = 'INVALID_TOKEN';
    errorMessage = 'Authentication token is invalid or malformed';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    errorCode = 'TOKEN_EXPIRED';
    errorMessage = 'Authentication token has expired. Please log in again.';
  }
  // Donation-Specific Errors
  else if (errorCode === 'CAMPAIGN_NOT_FOUND') {
    statusCode = 404;
  } else if (errorCode === 'CAMPAIGN_INACTIVE') {
    statusCode = 409;
  } else if (errorCode === 'PAYMENT_METHOD_NOT_ACCEPTED') {
    statusCode = 400;
  } else if (errorCode === 'DONATION_NOT_FOUND') {
    statusCode = 404;
  } else if (errorCode === 'INSUFFICIENT_FUNDS') {
    statusCode = 402; // Payment Required
  } else if (errorCode === 'FORBIDDEN' || errorCode === 'UNAUTHORIZED') {
    statusCode = statusCode === 403 ? 403 : 401;
  }

  // ============================================================================
  // Build Error Response
  // ============================================================================

  // The website shows `message`. Never show people our internals.
  // (A 503 is one we wrote ourselves, such as "email isn't set up yet".)
  if (statusCode >= 500 && statusCode !== 503 && process.env.NODE_ENV === 'production') {
    errorMessage = 'Something went wrong on our side. Please try again.';
  }

  const errorResponse = {
    success: false,
    message: errorMessage,
    error: {
      code: errorCode,
      message: errorMessage,
      timestamp: new Date().toISOString(),
      statusCode: statusCode
    }
  };

  // Include details if available
  if (errorDetails) {
    errorResponse.error.details = errorDetails;
  }

  // Include original error in development
  if (process.env.NODE_ENV !== 'production' && err.originalError) {
    errorResponse.error.originalError = err.originalError;
  }

  // Include request ID if available (for debugging)
  if (req.id) {
    errorResponse.error.requestId = req.id;
  }

  res.status(statusCode).json(errorResponse);
};

module.exports = { errorHandler };

