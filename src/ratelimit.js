'use strict';

/**
 * Dependency-free, in-memory throttling. Two pieces:
 *
 *   createRateLimiter()  a per-IP sliding-window volume cap, mounted on /api to
 *                        blunt floods (including the pre-auth body-parse DoS).
 *   createAuthGuard()    a per-IP failed-attempt lockout for the password
 *                        surface (login, requireAuth, /scan) so the single
 *                        shared secret cannot be guessed online.
 *
 * Trade-off, stated plainly: the counters live in this process only. On a
 * single always-on instance (Railway/Render/VPS) that is a real global ceiling.
 * On multi-instance or serverless (Vercel) each instance keeps its own counters,
 * so a distributed attacker gets N× the budget — still a large slowdown, not an
 * absolute cap. A shared store (Redis) would be needed for a hard global limit;
 * for a single-password personal tool the in-memory guard is proportionate.
 */

function clientIp(req) {
  // trust proxy is set in server.js, so req.ip is the real client behind the
  // platform load balancer.
  return (req && req.ip) || 'unknown';
}

function createRateLimiter({ windowMs, max, message } = {}) {
  const hits = new Map(); // ip -> { count, resetAt }
  let lastSweep = 0;

  return function rateLimiter(req, res, next) {
    const now = Date.now();
    if (now - lastSweep > windowMs) {
      lastSweep = now;
      for (const [ip, rec] of hits) if (rec.resetAt <= now) hits.delete(ip);
    }

    const ip = clientIp(req);
    let rec = hits.get(ip);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + windowMs };
      hits.set(ip, rec);
    }
    rec.count += 1;

    if (rec.count > max) {
      const retry = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({
        error: message || `Too many requests — slow down and try again in ${retry}s.`,
      });
    }
    next();
  };
}

function createAuthGuard({ maxFailures = 8, lockoutMs = 15 * 60 * 1000, windowMs = 15 * 60 * 1000 } = {}) {
  const rec = new Map(); // ip -> { fails, first, until }
  let lastSweep = 0;

  function sweep(now) {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [ip, r] of rec) {
      if ((r.until || 0) <= now && (r.first || 0) + windowMs <= now) rec.delete(ip);
    }
  }

  return {
    /** @returns {number} seconds remaining in a lockout, or 0 if not locked. */
    blocked(req) {
      const now = Date.now();
      sweep(now);
      const r = rec.get(clientIp(req));
      if (r && r.until && r.until > now) return Math.ceil((r.until - now) / 1000);
      return 0;
    },
    fail(req) {
      const now = Date.now();
      const ip = clientIp(req);
      let r = rec.get(ip);
      if (!r || (r.first && now - r.first > windowMs)) r = { fails: 0, first: now, until: 0 };
      r.fails += 1;
      if (r.fails >= maxFailures) r.until = now + lockoutMs;
      rec.set(ip, r);
    },
    succeed(req) {
      rec.delete(clientIp(req));
    },
  };
}

module.exports = { createRateLimiter, createAuthGuard };
