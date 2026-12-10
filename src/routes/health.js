const router = require('express').Router();
const db = require('../config/db');

router.get('/', async (_req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', service: 'mpesa-b2c-api', database: 'connected' });
  } catch (_error) {
    res.status(503).json({ status: 'degraded', service: 'mpesa-b2c-api', database: 'unavailable' });
  }
});
module.exports = router;
