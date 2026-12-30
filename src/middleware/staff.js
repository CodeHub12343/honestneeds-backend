const { authMiddleware } = require('./authMiddleware');
const { requireAdmin, requirePermission } = require('./adminAuth');
const { PERMISSIONS } = require('../config/adminRoles');

/**
 * For staff addresses outside /api/admin: signed in, on staff, and holding at
 * least one of these permissions. Checking only for the "admin" role would let
 * someone hired to answer support messages approve prizes and refunds.
 */
const staff = (...permissions) => [authMiddleware, requireAdmin, requirePermission(...permissions)];

module.exports = { staff, PERMISSIONS };
