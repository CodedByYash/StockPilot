import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Brute-force protection for the credential endpoints.
 *
 * Two limiters are stacked on POST /auth/login and POST /auth/register:
 *
 *  1. per IP + email: stops guessing one account's password
 *  2. per IP:         stops one client cycling through many accounts
 *
 * Only FAILED requests (status >= 400) count (`skipSuccessfulRequests`), so
 * normal logins never use up the budget. Two limiters are used instead of one
 * so a single noisy IP can't lock everyone else out of their own account,
 * which matters because behind a proxy many users can share one apparent IP.
 *
 * CAVEAT, stated plainly: the default store is in-memory and per process.
 * On Vercel each warm function instance has its own counters, so this is
 * best-effort throttling, not a hard guarantee. For strict enforcement swap in
 * a shared store (Redis, or a Mongo-backed store) via the `store` option.
 */
export interface AuthLimiterOptions {
  windowMs?: number;
  /** failed attempts allowed per IP + email per window */
  perAccount?: number;
  /** failed attempts allowed per IP per window */
  perIp?: number;
}

const tooMany = (what: string) => ({
  error: `Too many failed ${what} attempts. Please wait a few minutes and try again.`,
});

const emailOf = (req: Request): string => {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
};

export function createAuthLimiters(options: AuthLimiterOptions = {}): RequestHandler[] {
  const windowMs = options.windowMs ?? 15 * 60 * 1000;

  const shared = {
    windowMs,
    standardHeaders: 'draft-7' as const,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
  };

  return [
    rateLimit({
      ...shared,
      limit: options.perAccount ?? 5,
      keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? 'unknown')}|${emailOf(req)}`,
      message: tooMany('login'),
    }),
    rateLimit({
      ...shared,
      limit: options.perIp ?? 30,
      keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
      message: tooMany('login'),
    }),
  ];
}
