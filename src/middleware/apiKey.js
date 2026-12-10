const env = require('../config/env');
const crypto = require('crypto');

module.exports = function apiKey(req, res, next) {
  const supplied = req.get('x-api-key');
  const provided = Buffer.from(supplied || '');
  const expected = Buffer.from(env.apiKey);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(
    provided.length === expected.length ? provided : Buffer.alloc(expected.length), expected
  ) || !supplied) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
};
