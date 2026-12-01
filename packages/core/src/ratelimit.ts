import "server-only";
import { sql } from "./db";

/** Fixed-window limiter shared across instances. true = allowed. Always uses the privileged pool. */
export async function rateLimit(key: string, max: number, windowSeconds: number, cost = 1): Promise<boolean> {
  const n = Math.max(1, Math.floor(cost)); // cost = units this call uses (e.g. recipients of one email)
  const [r] = await sql()<{ count: number }[]>`
    insert into one.rate_limits (key, window_start, count)
    values (${key}, to_timestamp(floor(extract(epoch from now()) / ${windowSeconds}) * ${windowSeconds}), ${n})
    on conflict (key, window_start) do update set count = one.rate_limits.count + ${n}
    returning count`;
  return (r?.count ?? 0) <= max;
}

export class RateLimitError extends Error {
  readonly code = "RATE_LIMITED";
  constructor(message = "Too many attempts. Please wait a bit and try again.") {
    super(message);
    this.name = "RateLimitError";
  }
}

/**
 * Idempotency keys for outbound messages: check before sending, mark only after a successful send, so a failed
 * send is retried by the job instead of being recorded as done. (Concurrent duplicates are additionally covered
 * by the provider's Idempotency-Key header where supported.)
 */
export async function idempotencyUsed(key: string): Promise<boolean> {
  const r = await sql()`select 1 from one.rate_limits where key = ${`idem:${key}`} and window_start > now() - interval '1 day' limit 1`;
  return r.length > 0;
}
export async function markIdempotency(key: string): Promise<void> {
  await sql()`insert into one.rate_limits (key, window_start, count) values (${`idem:${key}`}, now(), 1) on conflict do nothing`;
}
