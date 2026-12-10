function rateLimit({ windowMs = 60000, max = 60, skip = () => false } = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    if (skip(req)) return next();
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + windowMs };
    bucket.count += 1;
    buckets.set(key, bucket);
    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', Math.max(0, max - bucket.count));
    res.setHeader('RateLimit-Reset', Math.ceil(bucket.resetAt / 1000));
    if (bucket.count > max) return res.status(429).json({ error: 'Too many requests' });
    if (buckets.size > 10000) {
      for (const [id, value] of buckets) if (value.resetAt <= now) buckets.delete(id);
    }
    next();
  };
}

module.exports = rateLimit;
