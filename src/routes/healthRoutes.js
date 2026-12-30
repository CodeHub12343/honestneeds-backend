const express = require('express');
const { handleHealthCheck, handleMetrics } = require('../controllers/healthController');

const { staff, PERMISSIONS } = require('../middleware/staff');

const router = express.Router();

/**
 * GET /health
 * Basic health check - used by load balancers for liveness probe
 */
router.get('/', handleHealthCheck);

/**
 * GET /metrics
 * Speeds, errors and memory: for staff
 */
router.get('/metrics', staff(PERMISSIONS.ANALYTICS_VIEW), handleMetrics);

module.exports = router;
