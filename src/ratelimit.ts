/**
 * Phase 10 — rate limiting.
 *
 * Sliding-window counters per user and per (user, action-kind). Pure
 * in-memory: per warm serverless instance. That stops floods on one
 * instance; it is NOT a global limit across instances (known limit).
 */

interface Window {
  timestamps: number[];
  windowMs: number;
}

const windows = new Map<string, Window>();

export interface LimitSpec {
  max: number;
  windowMs: number;
}

export const LIMITS = {
  messages: { max: 15, windowMs: 10_000 },
  providerCalls: { max: 45, windowMs: 60_000 },
  destructive: { max: 6, windowMs: 60_000 },
} as const;

/**
 * Bucket key. The optional scope (provider + account id) isolates the
 * destructive bucket per connected account, so hammering one account
 * does not lock destructive actions on another — and the limit still
 * binds per account, never globally across users.
 */
export function rateLimitKey(userId: number, kind: keyof typeof LIMITS, scope?: string): string {
  return scope ? `${kind}:${userId}:${scope}` : `${kind}:${userId}`;
}

/** Scope string for a provider account bucket. Never include a token. */
export function accountScope(provider?: string, accountId?: string): string | undefined {
  if (!provider) return undefined;
  return accountId ? `${provider}:${accountId}` : provider;
}

/** Returns { ok } or { ok: false, retryAfterSec }. */
export function checkLimit(
  userId: number,
  kind: keyof typeof LIMITS,
  spec: LimitSpec = LIMITS[kind],
  scope?: string
): { ok: true } | { ok: false; retryAfterSec: number } {
  const key = rateLimitKey(userId, kind, scope);
  const now = Date.now();
  const w = windows.get(key) ?? { timestamps: [], windowMs: spec.windowMs };
  w.timestamps = w.timestamps.filter((t) => now - t < spec.windowMs);

  if (w.timestamps.length >= spec.max) {
    const oldest = w.timestamps[0];
    windows.set(key, w);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((oldest + spec.windowMs - now) / 1000)) };
  }

  w.timestamps.push(now);
  windows.set(key, w);

  // Opportunistic GC so the map can't grow unbounded.
  if (windows.size > 5000) {
    for (const [k, v] of windows) {
      // Expire each window by its own length, never the current call's.
      if (v.timestamps.every((t) => now - t >= v.windowMs)) windows.delete(k);
    }
  }
  return { ok: true };
}

/**
 * Destructive-action limit keyed user + provider + account where the
 * account is known, falling back to the plain per-user bucket.
 */
export function checkDestructiveLimit(
  userId: number,
  provider?: string,
  accountId?: string
): { ok: true } | { ok: false; retryAfterSec: number } {
  return checkLimit(userId, "destructive", LIMITS.destructive, accountScope(provider, accountId));
}

/** Test hook. */
export function _resetLimits() {
  windows.clear();
}
