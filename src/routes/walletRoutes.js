/**
 * What someone has earned by sharing. Campaign owners pay sharers directly, so
 * nothing is held here: asking to be paid lives at /sharer/payout-requests and
 * payout accounts at /payment-methods.
 */
const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const WalletController = require('../controllers/WalletController');

router.get('/balance', authMiddleware, WalletController.getBalance);
router.get('/transactions', authMiddleware, WalletController.getTransactionHistory);

module.exports = router;
