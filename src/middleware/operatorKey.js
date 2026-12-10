const crypto = require('node:crypto');
const env = require('../config/env');

module.exports = function operatorKey(req, res, next) {
  if (!env.operatorApiKey) return res.status(503).json({ error: 'Operator API key is not configured' });
  const provided = Buffer.from(req.get('x-api-key') || '');
  const expected = Buffer.from(env.operatorApiKey);
  const equal = provided.length === expected.length && crypto.timingSafeEqual(
    provided.length === expected.length ? provided : Buffer.alloc(expected.length), expected
  );
  if (!equal) return res.status(401).json({ error: 'Unauthorized' });
  return next();
};
