const { randomUUID } = require('node:crypto');

module.exports = function requestContext(req, res, next) {
  req.id = randomUUID();
  const started = Date.now();
  res.setHeader('X-Request-Id', req.id);
  res.on('finish', () => {
    console.log(JSON.stringify({
      level: 'info', event: 'http_request', requestId: req.id,
      method: req.method, path: req.path, status: res.statusCode,
      durationMs: Date.now() - started
    }));
  });
  next();
};
