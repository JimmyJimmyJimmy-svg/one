/**
 * Paths the access gate (middleware.ts) lets through without the code. Each one authenticates itself; nothing here is a page.
 * Adding a path needs a reason in this list and a case in packages/core/test/access-gate.test.ts.
 */
export const EXEMPT: readonly RegExp[] = [
  /^\/api\/core\/webhooks\//, // provider signature per channel
  /^\/api\/core\/inbound\//, // provider signature + per-workspace address
  /^\/api\/core\/cron$/, // own bearer (CRON_SECRET)
  /^\/api\/health$/, // liveness, no data
  /^\/access-code$/, // the gate's own sign-in page
  // Integrations inbound hooks: provider signature + unguessable per-hook token (packages/integrations webhooks/inbound.ts).
  /^\/api\/public\/[^/]+\/integrations\/hooks\/[^/]+$/,
  // Integrations test hosts: own client secret; 404 unless ONE_INTEGRATIONS_MOCKS=1 (server/mockhost.ts).
  /^\/api\/public\/[^/]+\/integrations\/mock(?:\/.*)?$/,
];

export function isExempt(path: string): boolean {
  return EXEMPT.some((r) => r.test(path));
}
