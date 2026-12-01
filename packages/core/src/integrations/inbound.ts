import "server-only";
import type { OneEvents } from "@one/contract";
import { sql } from "../db";
import { eventsFor } from "../services";
import { inboundDomain } from "./email";

type Inbound = OneEvents["core.channel.inbound"];

/**
 * Run fn once per provider event id (webhook retries are skipped). If fn throws, the receipt is removed so the
 * provider's retry is processed again (at-least-once). Returns undefined for a duplicate.
 */
export async function onceForReceipt<T>(provider: string, eventId: string, fn: () => Promise<T>): Promise<T | undefined> {
  // Claim: new id, or a claim that never finished (function killed mid-run) and is older than 2 minutes.
  const rows = await sql()`insert into one.webhook_receipts (provider, event_id, done) values (${provider}, ${eventId}, false)
    on conflict (provider, event_id) do update set received_at = now()
    where not one.webhook_receipts.done and one.webhook_receipts.received_at < now() - interval '2 minutes'
    returning 1`;
  if (!rows.length) return undefined;
  try {
    const out = await fn();
    await sql()`update one.webhook_receipts set done = true where provider = ${provider} and event_id = ${eventId}`;
    return out;
  } catch (e) {
    await sql()`delete from one.webhook_receipts where provider = ${provider} and event_id = ${eventId}`.catch(() => undefined);
    throw e;
  }
}

export async function publishInbound(workspaceId: string, payload: Inbound): Promise<string> {
  return eventsFor(workspaceId, "core", null).publish("core.channel.inbound", payload);
}

const addrRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g;
export const bareAddress = (s: string) => (s.match(addrRe)?.[0] ?? s).toLowerCase();

/**
 * Route an inbound email to its workspace: first by reply address r+<code>@<inbound domain> in To/Cc,
 * then by In-Reply-To / References against Message-IDs we sent. Returns null when it matches nothing.
 */
export async function routeInboundEmail(input: {
  from: string; to: string[]; cc?: string[]; subject: string | null; text: string; html: string | null;
  headers: Record<string, string>; providerId: string | null; receivedAt?: string;
}): Promise<{ workspaceId: string; eventId: string; token: string | null } | null> {
  const domain = inboundDomain();
  const recipients = [...input.to, ...(input.cc ?? [])].map(bareAddress);
  let ws: string | null = null, token: string | null = null, mod: string | null = null, to = recipients[0] ?? "";
  for (const a of recipients) {
    const m = /^r\+([a-f0-9]{24})@(.+)$/.exec(a);
    if (!m || m[2] !== domain) continue;
    const [row] = await sql()<{ workspace_id: string; token: string; module_id: string }[]>`select workspace_id, token, module_id from one.inbound_addresses where code = ${m[1]!}`;
    if (row) { ws = row.workspace_id; token = row.token; mod = row.module_id; to = a; break; }
  }
  if (!ws) {
    const h = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const ids = `${h["in-reply-to"] ?? ""} ${h["references"] ?? ""}`.match(/<[^<>\s]+>/g) ?? [];
    if (ids.length) {
      const [row] = await sql()<{ workspace_id: string; module_id: string | null }[]>`select workspace_id, module_id from one.outbox where message_id = any(${ids}) and workspace_id is not null limit 1`;
      if (row) { ws = row.workspace_id; mod = row.module_id; }
    }
  }
  if (!ws) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) if (/^(message-id|in-reply-to|references|date|reply-to|auto-submitted|list-id|authentication-results)$/i.test(k)) headers[k.toLowerCase()] = String(v).slice(0, 2000);
  // Which module the reply belongs to (the token's issuer or the original sender). Consumers must check it.
  if (mod) headers["x-one-module"] = mod;
  const eventId = await publishInbound(ws, {
    channel: "email", module: mod, from: bareAddress(input.from), to, token, subject: input.subject?.slice(0, 500) ?? null,
    text: input.text.slice(0, 100_000), html: input.html ? input.html.slice(0, 300_000) : null, headers,
    providerId: input.providerId, chatId: null, receivedAt: input.receivedAt ?? new Date().toISOString(),
  });
  return { workspaceId: ws, eventId, token };
}

/** Publish core.email.delivery for every outbox row of a sent message. */
export async function publishDelivery(match: { providerId?: string; messageId?: string }, status: OneEvents["core.email.delivery"]["status"], detail: string | null, recipients?: string[]) {
  const rows = await sql()<{ workspace_id: string; module_id: string; recipient: string; message_id: string }[]>`
    select workspace_id, module_id, recipient, message_id from one.outbox
    where channel = 'email' and workspace_id is not null and module_id is not null and message_id is not null
      and ${match.providerId ? sql()`provider_id = ${match.providerId}` : sql()`message_id = ${match.messageId ?? ""}`}`;
  const want = recipients?.map(bareAddress);
  let n = 0;
  for (const r of rows) {
    if (want && want.length && !want.includes(r.recipient.toLowerCase())) continue;
    await eventsFor(r.workspace_id, "core", null).publish("core.email.delivery", { messageId: r.message_id, module: r.module_id, recipient: r.recipient, status, detail });
    n++;
  }
  return n;
}

export { verifySvix, safeEqual } from "../webhook-sig";
