import type { Instrumentation } from "next";

/**
 * Server render / action / route errors -> one.request_errors (best-effort) + stderr, so a production
 * "Application error" digest can be traced (read via POST /api/core/dev/errors on a server with dev tools on).
 */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  const e = err as Error & { digest?: string };
  const row = {
    digest: e.digest, // path without query string: sign-in and verification tokens travel there
    path: request.path.split("?")[0], method: request.method, routePath: context.routePath, routeType: context.routeType,
    message: String(e?.message ?? err), stack: e?.stack,
  };
  console.error("[one] request error", row.digest ?? "", row.method, row.path, row.message);
  // Registered by @one/core (runner.ts) when core loads; absent in the edge runtime or before core loaded.
  const rec = (globalThis as { __oneRecordRequestError?: (r: typeof row) => Promise<void> }).__oneRecordRequestError;
  if (rec) await rec(row);
};
