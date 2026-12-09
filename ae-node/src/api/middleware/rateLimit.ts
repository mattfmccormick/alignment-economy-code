import { Request, Response, NextFunction } from 'express';

interface RateEntry {
  count: number;
  windowStart: number;
}

// accountLimits backs accountRateLimit (post-auth, per route family); ipLimits
// the app-wide pre-auth limiter.
const accountLimits = new Map<string, RateEntry>();
const ipLimits = new Map<string, RateEntry>();

const WINDOW_MS = 60_000;
const IP_LIMIT = 200;

function checkLimit(
  map: Map<string, RateEntry>,
  key: string,
  limit: number,
  now: number,
): { allowed: boolean; retryAfter: number } {
  const entry = map.get(key);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    map.set(key, { count: 1, windowStart: now });
    return { allowed: true, retryAfter: 0 };
  }
  entry.count++;
  if (entry.count > limit) {
    const retryAfter = Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000);
    return { allowed: false, retryAfter };
  }
  return { allowed: true, retryAfter: 0 };
}

export function rateLimitMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const isWrite = req.method !== 'GET';

    // IP limit
    const ipCheck = checkLimit(ipLimits, ip, IP_LIMIT, now);
    if (!ipCheck.allowed) {
      res.set('Retry-After', String(ipCheck.retryAfter));
      res.status(429).json({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many requests', details: { retryAfter: ipCheck.retryAfter } },
      });
      return;
    }

    // The per-account limiter that used to live here was a denial-of-service
    // vector, not a protection (audit #24). It keyed on
    // req.body.accountId || req.params.id - both attacker-supplied and, because
    // this middleware runs app-wide BEFORE authMiddleware, unauthenticated.
    // Anyone could send WRITE_LIMIT writes carrying a victim accountId and lock
    // that victim out of every write for the window, from one IP, with no
    // signature. The key cannot be trusted pre-auth, so keeping it bought
    // nothing; the IP limiter above is the real pre-auth defence. A genuine
    // per-account limit belongs AFTER auth sets req.accountId, as router-level
    // middleware - that is the follow-up.
    void isWrite;

        next();
  };
}

/**
 * Per-account limit for one route family, placed AFTER authMiddleware so the
 * key is the signed-in account, not an attacker-supplied id (the flaw that
 * retired the old pre-auth limiter above). `name` keeps families apart, so
 * heavy use of one route does not lock an account out of the others.
 * In memory, like the IP limiter: a restart forgets it.
 */
export function accountRateLimit(name: string, limit: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const accountId = req.accountId;
    if (!accountId) {
      next();
      return;
    }
    const now = Date.now();
    const key = `${name}:${accountId}`;
    const entry = accountLimits.get(key);
    if (!entry || now - entry.windowStart > windowMs) {
      accountLimits.set(key, { count: 1, windowStart: now });
      next();
      return;
    }
    entry.count++;
    if (entry.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests from this account. Wait a little and try again.',
          details: { retryAfter },
        },
      });
      return;
    }
    next();
  };
}

export function resetRateLimits(): void {
  accountLimits.clear();
  ipLimits.clear();
}
