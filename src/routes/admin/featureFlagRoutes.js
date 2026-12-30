/**
 * Admin feature-flag routes.
 * Mounted at /api/admin/feature-flags by src/routes/admin/index.js.
 *
 * Auth: inherits authMiddleware + requireAdmin from the admin index.
 * Writes additionally require super_admin OR finance role (writes change
 * platform behaviour, so this is treated as a configuration mutation).
 */

const express = require('express');

const { requirePermission } = require('../../middleware/adminAuth');
const { PERMISSIONS } = require('../../config/adminRoles');
const controller = require('../../controllers/admin/FeatureFlagController');

const router = express.Router();

router.get('/', requirePermission(PERMISSIONS.CONFIG_VIEW), controller.list);

router.post('/bulk', requirePermission(PERMISSIONS.CONFIG_MANAGE), controller.bulkSet);
router.post('/:key', requirePermission(PERMISSIONS.CONFIG_MANAGE), controller.set);
router.delete('/:key', requirePermission(PERMISSIONS.CONFIG_MANAGE), controller.reset);

module.exports = router;
