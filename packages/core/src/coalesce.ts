/**
 * At most one run in flight. Calls made while a run is going are counted and served by one follow-up run that gets the
 * count (so the caller can size it); every caller gets the promise of the run that covers it.
 *
 * Used by the after-request job kicker (next.ts): it used to start one job runner per published event, so a request
 * that published 30 events ran 30 runners at once in the same process, each holding pool connections (in the
 * demo-seed deadlock, that fan-out filled the pool).
 */
export function coalescing(run: (calls: number) => Promise<unknown>): () => Promise<void> {
  let current: Promise<void> | null = null;
  let waiting = 0;
  return () => {
    waiting++;
    if (current) return current;
    current = (async () => {
      try {
        while (waiting > 0) {
          const n = waiting;
          waiting = 0;
          try { await run(n); } catch { /* a failed run must not stop later ones; the cron sweep retries jobs */ }
        }
      } finally {
        current = null;
      }
    })();
    return current;
  };
}
