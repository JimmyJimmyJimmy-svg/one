/**
 * Outbound webhook delivery. Each curated event (events.ts) fans out to the workspace's enabled endpoints that
 * subscribed to it: one integrations.webhook.deliver job per endpoint carrying the envelope (so retries resend the
 * same bytes and id). The body is signed through ctx.connections.hmac on the endpoint's secret connection and POSTed
 * through ctx.connections.fetch on that connection (allowedHosts = endpoint host + core's public-host guard).
 * Every attempt is a webhook_deliveries row. Failing continuously for 3 days disables the endpoint with a reason.
 */
// Type-only contract import: keeps this file loadable by node --experimental-strip-types tests.
import type { EventSubscription, JobDefinition, ModuleContext, OneEvent } from "@one/contract";
import { afterAttempt, envelope, shouldDisable, signatureHeader, signedPayload, SIGNATURE_HEADER } from "./outbound.ts";
import { publicPayload, WEBHOOK_EVENTS } from "./events.ts";

declare module "@one/contract" {
  interface OneJobs {
    "integrations.webhook.deliver": { endpointId: string; eventId: string; type: string; occurredAt: string; data: unknown; attempt: number; firstAttemptAt: string | null };
  }
}

type DeliverPayload = { endpointId: string; eventId: string; type: string; occurredAt: string; data: unknown; attempt: number; firstAttemptAt: string | null };

/** Event -> pending deliveries (one job per subscribed endpoint). */
export async function fanOut(ctx: ModuleContext, ev: { id: string; type: string; payload: unknown; occurredAt: string }): Promise<number> {
  const eps = await ctx.db.tx((sql) => sql<{ id: string }>`select id from one_integrations.webhook_endpoints
    where workspace_id = one.current_workspace_id() and enabled and ${ev.type} = any(events)`);
  for (const e of eps) {
    await ctx.jobs.enqueue("integrations.webhook.deliver", { endpointId: e.id, eventId: ev.id, type: ev.type, occurredAt: ev.occurredAt, data: publicPayload(ev.payload), attempt: 1, firstAttemptAt: null },
      { key: `${e.id}:${ev.id}:1`, maxAttempts: 1 });
  }
  return eps.length;
}

export const webhookSubscriptions: EventSubscription<any>[] = WEBHOOK_EVENTS.map((d) =>
  ({ id: `webhook-out-${d.type.replace(/\./g, "-")}`, type: d.type as any, handler: async (ev: OneEvent<any>, ctx: ModuleContext) => {
    // Replayed deliveries (app was off) are old news; webhooks only carry live events.
    if (ev.replayed) return;
    await fanOut(ctx, { id: ev.id, type: ev.type, payload: ev.payload, occurredAt: ev.occurredAt });
  } }),
);

export interface AttemptDeps {
  now: () => Date;
  hmac: (connectionId: string, data: string) => Promise<{ hex: string }>;
  post: (connectionId: string, req: Request) => Promise<Response>;
}

/** One attempt. Returns what happened; the job wrapper records it and schedules the retry. */
export async function attemptDelivery(p: DeliverPayload, ep: { url: string; secret_connection_id: string }, workspaceSlug: string, deps: AttemptDeps): Promise<{ status: number | null; ms: number }> {
  const { body } = envelope({ eventId: p.eventId, type: p.type, createdAt: new Date(p.occurredAt), workspaceSlug, data: p.data });
  const t = Math.floor(deps.now().getTime() / 1000);
  const { hex } = await deps.hmac(ep.secret_connection_id, signedPayload(t, body));
  const started = Date.now();
  try {
    const res = await deps.post(ep.secret_connection_id, new Request(ep.url, {
      method: "POST", body,
      headers: { "content-type": "application/json", "user-agent": "One-Webhooks/1.0", [SIGNATURE_HEADER]: signatureHeader(t, [hex]), "one-event-id": p.eventId, "one-event-type": p.type, "one-delivery-attempt": String(p.attempt) },
    }));
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, ms: Date.now() - started };
  } catch {
    return { status: null, ms: Date.now() - started };
  }
}

export const deliverJob: JobDefinition<"integrations.webhook.deliver"> = { name: "integrations.webhook.deliver", handler: async (p, ctx) => {
  const [ep] = await ctx.db.tx((sql) => sql<{ id: string; url: string; secret_connection_id: string; enabled: boolean; failing_since: string | null }>`
    select id, url, secret_connection_id, enabled, failing_since from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id() and id = ${p.endpointId}`);
  if (!ep || !ep.enabled) return;
  const now = new Date();
  const first = p.firstAttemptAt ? new Date(p.firstAttemptAt) : now;
  const r = await attemptDelivery(p, ep, ctx.workspace.slug, {
    now: () => now,
    hmac: (id, data) => ctx.connections.hmac(id, "secret", "sha256", data),
    post: (id, req) => ctx.connections.fetch(id, req),
  });
  const outcome = afterAttempt(p.attempt, r.status, first);
  const status = outcome.kind === "delivered" ? "delivered" : outcome.kind === "gave_up" ? "gave_up" : "failed";
  await ctx.db.tx(async (sql) => {
    await sql`insert into one_integrations.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, attempt, status, response_code, duration_ms, next_attempt_at)
      values (one.current_workspace_id(), ${ep.id}, ${p.eventId}, ${p.type}, ${p.attempt}, ${status}, ${r.status}, ${r.ms}, ${outcome.kind === "retry" ? outcome.nextAttemptAt.toISOString() : null})
      on conflict (workspace_id, endpoint_id, event_id, attempt) do nothing`;
    if (outcome.kind === "delivered") {
      await sql`update one_integrations.webhook_endpoints set failing_since = null where workspace_id = one.current_workspace_id() and id = ${ep.id} and failing_since is not null`;
    } else {
      const since = ep.failing_since ? new Date(ep.failing_since) : now;
      if (shouldDisable(since, now)) {
        await sql`update one_integrations.webhook_endpoints set enabled = false,
            disabled_reason = ${"Turned off after 3 days of failed deliveries. Check the address works, then turn it back on."}
          where workspace_id = one.current_workspace_id() and id = ${ep.id}`;
      } else if (!ep.failing_since) {
        await sql`update one_integrations.webhook_endpoints set failing_since = now() where workspace_id = one.current_workspace_id() and id = ${ep.id}`;
      }
    }
  });
  if (outcome.kind === "retry") {
    await ctx.jobs.enqueue("integrations.webhook.deliver", { ...p, attempt: p.attempt + 1, firstAttemptAt: first.toISOString() },
      { key: `${ep.id}:${p.eventId}:${p.attempt + 1}`, runAt: outcome.nextAttemptAt, maxAttempts: 1 });
  }
} };

/** "Send a test event" button: a signed ping to one endpoint, result returned at once. */
export async function sendTestEvent(ctx: ModuleContext, endpointId: string): Promise<{ status: number | null; ok: boolean; missing?: true }> {
  ctx.requirePermission("core.integrations.manage");
  const [ep] = await ctx.db.tx((sql) => sql<{ id: string; url: string; secret_connection_id: string }>`select id, url, secret_connection_id from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id() and id = ${endpointId}`);
  if (!ep) return { status: null, ok: false, missing: true };
  const p: DeliverPayload = { endpointId: ep.id, eventId: `test_${Date.now().toString(36)}`, type: "integrations.test", occurredAt: new Date().toISOString(), data: { message: "This is a test event from One." }, attempt: 1, firstAttemptAt: null };
  const r = await attemptDelivery(p, ep, ctx.workspace.slug, { now: () => new Date(), hmac: (id, data) => ctx.connections.hmac(id, "secret", "sha256", data), post: (id, req) => ctx.connections.fetch(id, req) });
  await ctx.db.tx((sql) => sql`insert into one_integrations.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, attempt, status, response_code, duration_ms)
    values (one.current_workspace_id(), ${ep.id}, ${p.eventId}, ${p.type}, 1, ${r.status !== null && r.status >= 200 && r.status < 300 ? "delivered" : "failed"}, ${r.status}, ${r.ms})`);
  return { status: r.status, ok: r.status !== null && r.status >= 200 && r.status < 300 };
}
