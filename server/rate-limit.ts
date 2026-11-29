import type { RequestHandler } from 'express';

type Bucket = { tokens: number; updatedAt: number; expiresAt: number };
/** Bounded admission state; query strings and attacker-supplied IDs are not keys. */
export function createRateLimit({ capacity = 5000, now = Date.now } = {}) {
  const buckets = new Map<string, Bucket>();
  let inFlight = 0;
  function take(key: string, perMinute: number, burst: number): boolean {
    const time = now();
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= capacity) for (const [name, value] of buckets) if (value.expiresAt <= time) buckets.delete(name);
      if (buckets.size >= capacity) return false;
      bucket = { tokens: burst, updatedAt: time, expiresAt: time + 300000 }; buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(burst, bucket.tokens + (time - bucket.updatedAt) / 60000 * perMinute);
    bucket.updatedAt = time; bucket.expiresAt = time + 300000;
    if (bucket.tokens < 1) return false;
    bucket.tokens--; return true;
  }
  const middleware: RequestHandler = (req, res, next) => {
    const sensitive = req.method === 'POST' && ['/api/auth/telegram', '/api/auth/demo'].includes(req.path);
    if (inFlight >= 128 || !take('global', 1800, 300)) return void res.status(503).json({ error: { code: 'SERVER_BUSY', message: 'Сервис занят. Повторите позже.' } });
    if (!take(`${sensitive ? 'auth' : 'ip'}:${req.ip || req.socket.remoteAddress || 'unknown'}`, sensitive ? 20 : 360, sensitive ? 8 : 60)) {
      res.setHeader('Retry-After', '10'); return void res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Слишком много запросов. Повторите позже.' } });
    }
    inFlight++;
    let released = false;
    const release = () => { if (!released) { released = true; inFlight--; } };
    res.once('finish', release); res.once('close', release); next();
  };
  return { middleware, take };
}
