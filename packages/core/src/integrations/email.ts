import "server-only";
import type { EmailMessage, EmailProvider, SendResult, PersonEmailSendResult } from "@one/contract";
import { installedModules } from "../registry";
import { sql } from "../db";
import { config } from "../env";
import { idempotencyUsed, markIdempotency, rateLimit } from "../ratelimit";
import { randomUUID, createHmac } from "node:crypto";

const ALLOWED_HEADERS = new Set(["in-reply-to", "references", "list-unsubscribe", "list-unsubscribe-post", "x-entity-ref-id"]);

function allowed(addr: string): boolean {
  const list = config.emailAllowlist();
  // Staging (noindex) with no allow-list never sends to anyone.
  if (list.length === 0) return process.env.ONE_NOINDEX === "false";
  const a = addr.toLowerCase();
  return list.some((p) => (p.startsWith("*@") ? a.endsWith(p.slice(1)) : a === p));
}

async function record(workspaceId: string | null, moduleId: string | null, to: string, msg: EmailMessage, r: SendResult, messageId: string) {
  await sql()`insert into one.outbox (workspace_id, module_id, channel, recipient, subject, body, status, provider_id, error, message_id, tags)
    values (${workspaceId}, ${moduleId}, 'email', ${to}, ${msg.subject}, ${msg.text}, ${r.status}, ${r.id ?? null}, ${r.error ?? null}, ${messageId},
      ${msg.tags ? sql().json(msg.tags as never) : null})`;
}

/**
 * Resend adapter (fetch, no SDK). Staging: recipients outside ONE_EMAIL_ALLOWLIST are suppressed and only
 * recorded in one.outbox. ONE_EMAIL_MODE=log records everything without sending.
 */
type PersonSender = { send: (m: import("@one/contract").PersonEmail) => Promise<PersonEmailSendResult | null> };

export async function sendEmailRaw(workspaceId: string | null, msg: EmailMessage, moduleId: string | null = null, person: PersonSender | null = null, fallbackIn?: string): Promise<SendResult> {
  let fallback = fallbackIn;
  const idem = msg.idempotencyKey ? `email:${workspaceId ?? "sys"}:${msg.idempotencyKey}` : null;
  if (idem && (await idempotencyUsed(idem))) return { ok: true, status: "suppressed", error: "duplicate (idempotencyKey already used)" };
  const messageId = `<${randomUUID()}@${config.emailFrom().split("@")[1] ?? "one.local"}>`;
  const headers: Record<string, string> = { "Message-ID": messageId };
  for (const [k, v] of Object.entries(msg.headers ?? {})) if (ALLOWED_HEADERS.has(k.toLowerCase()) && !/[\r\n]/.test(v)) headers[k] = v;
  const sendable = msg.to.filter(allowed);
  const suppressed = msg.to.filter((a) => !allowed(a));
  let result: SendResult = { ok: true, status: "suppressed", messageId };
  if (person) {
    // v1.3.6 sendAs "me": the person's own account through the module that holds it (integrations).
    let r: PersonEmailSendResult | null = null;
    if (sendable.length && config.emailMode() !== "log") {
      try {
        r = await person.send({ to: sendable, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}), ...(msg.replyTo ? { replyTo: msg.replyTo } : {}), headers });
      } catch (e) {
        r = { ok: false, error: (e as Error).message };
      }
    } else r = { ok: true, fromAddress: "" };
    if (r) {
      result = r.ok
        ? { ok: true, id: r.providerMessageId, messageId, status: sendable.length && config.emailMode() !== "log" ? "sent" : "suppressed", sentAs: "me" }
        : { ok: false, status: "failed", error: r.error, sentAs: "me" };
      for (const to of sendable) await record(workspaceId, moduleId, to, msg, result, messageId);
      for (const to of suppressed) await record(workspaceId, moduleId, to, msg, { ok: true, status: "suppressed" }, messageId);
      if (idem && result.status !== "failed") await markIdempotency(idem);
      return result;
    }
    fallback = "Sent from the workspace address: you have no connected email account that can send.";
  }
  if (sendable.length && config.emailMode() === "resend" && process.env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json", ...(msg.idempotencyKey ? { "Idempotency-Key": `${workspaceId ?? "sys"}:${msg.idempotencyKey}`.slice(0, 256) } : {}) },
        body: JSON.stringify({
          from: `${fromDisplay(workspaceId, msg.fromName)} <${config.emailFrom()}>`,
          to: sendable,
          subject: msg.subject,
          text: msg.text,
          ...(msg.html ? { html: msg.html } : {}),
          ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
          headers,
          ...(msg.tags ? { tags: Object.entries(msg.tags).slice(0, 10).map(([name, value]) => ({ name: name.replace(/[^A-Za-z0-9_-]/g, "_"), value: String(value).replace(/[^A-Za-z0-9_-]/g, "_") })) } : {}),
        }),
      });
      const j = (await res.json().catch(() => null)) as { id?: string; message?: string } | null;
      result = res.ok ? { ok: true, id: j?.id, messageId, status: "sent" } : { ok: false, status: "failed", error: j?.message ?? `http ${res.status}` };
    } catch (e) {
      result = { ok: false, status: "failed", error: (e as Error).message };
    }
    for (const to of sendable) await record(workspaceId, moduleId, to, msg, result, messageId);
  } else {
    for (const to of sendable) await record(workspaceId, moduleId, to, msg, { ok: true, status: "suppressed" }, messageId);
  }
  for (const to of suppressed) await record(workspaceId, moduleId, to, msg, { ok: true, status: "suppressed" }, messageId);
  if (idem && result.status !== "failed") await markIdempotency(idem);
  if (msg.sendAs === "me") result = { ...result, sentAs: "workspace", ...(fallback ? { fallback } : {}) };
  return result;
}

/** Display name: workspace mail always reads "<name> via One" so a workspace cannot pose as One or another brand. */
function fromDisplay(workspaceId: string | null, name: string | undefined): string {
  const clean = (name ?? "").replace(/[<>"\r\n\\]/g, "").trim().slice(0, 50);
  if (!workspaceId) return clean || "One";
  return clean && !posesAsOne(clean) ? `${clean} via One` : "A One workspace";
}

/** True when a workspace sender name reads as One itself: "One", "One Billing", "ONE team", look-alike letters. */
export function posesAsOne(name: string): boolean {
  const LOOK: Record<string, string> = { "ο": "o", "о": "o", "Ο": "o", "О": "o", "ո": "n", "е": "e", "Е": "e", "ε": "e", "Ε": "e", "0": "o" };
  const folded = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split("").map((c) => LOOK[c] ?? c).join("").toLowerCase().trim();
  return /^one(\b|$)/.test(folded.replace(/[^a-z0-9 ]+/g, " ").trim());
}

/** The person-sender for sendAs "me", or a reason it cannot be used. */
async function personSender(workspaceId: string, personId: string | null): Promise<{ sender: PersonSender | null; fallback?: string }> {
  if (!personId) return { sender: null, fallback: "Sent from the workspace address: only messages you send yourself can go from your own account." };
  const active = (await sql()<{ module_id: string }[]>`select module_id from one.workspace_modules where workspace_id = ${workspaceId} and active`).map((r) => r.module_id);
  const mod = installedModules().find((m) => m.personEmailSender && active.includes(m.id));
  if (!mod?.personEmailSender) return { sender: null, fallback: "Sent from the workspace address: no app that can send from your own account is turned on." };
  const fn = mod.personEmailSender;
  return {
    sender: {
      async send(message) {
        const { systemActor } = await import("../workspaces");
        const { buildContext } = await import("../context");
        const ctx = buildContext(await systemActor(workspaceId), mod.id, personId);
        return fn({ ctx, personId, message });
      },
    },
  };
}

export const sendSystemEmail = (msg: EmailMessage) => sendEmailRaw(null, msg);

/** Per-workspace daily cap on module-sent email (abuse guard on the free tier). */
export const WORKSPACE_EMAIL_DAILY_CAP = 500;

/** New workspaces (first 7 days) get a smaller daily cap; all workspaces together share an hourly cap (sender reputation). */
export const NEW_WORKSPACE_EMAIL_DAILY_CAP = 50;
export const PLATFORM_EMAIL_HOURLY_CAP = 3000;
/** New workspaces (< 7 days) share this separate hourly bucket, so they cannot exhaust the established one. */
export const PLATFORM_YOUNG_EMAIL_HOURLY_CAP = 1000;
/** One account's new workspaces together, per day. */
export const NEW_OWNER_EMAIL_DAILY_CAP = 100;
/** Production only (ONE_NOINDEX=false): module email needs a workspace owner with a verified email address. */
const trustGateOn = () => process.env.ONE_NOINDEX === "false" && process.env.ONE_EMAIL_TRUST_GATE !== "off";
async function sendTrust(workspaceId: string): Promise<{ ok: true; dailyCap: number; young: boolean; ownerId: string | null } | { ok: false; error: string }> {
  if (!trustGateOn()) return { ok: true, dailyCap: WORKSPACE_EMAIL_DAILY_CAP, young: false, ownerId: null };
  const [r] = await sql()<{ young: boolean; verified: boolean; owner_id: string | null }[]>`
    select w.created_at > now() - interval '7 days' as young,
      (select m.principal_id from one.memberships m where m.workspace_id = w.id and m.role_id = 'owner' order by m.joined_at limit 1) as owner_id,
      exists (select 1 from one.memberships m join one.principals p on p.id = m.principal_id
              where m.workspace_id = w.id and m.role_id = 'owner' and p.email_verified_at is not null) as verified
    from one.workspaces w where w.id = ${workspaceId}`;
  if (!r) return { ok: false, error: "Workspace not found" };
  if (!r.verified) return { ok: false, error: "Verify your email address to send email from One." };
  return { ok: true, dailyCap: r.young ? NEW_WORKSPACE_EMAIL_DAILY_CAP : WORKSPACE_EMAIL_DAILY_CAP, young: r.young, ownerId: r.owner_id };
}

/** Domain that receives replies (MX -> inbound provider -> /api/core/webhooks/resend or /api/core/inbound/email). */
export const inboundDomain = () => (process.env.ONE_INBOUND_DOMAIN || "in.one.invalid").toLowerCase();

/** Short, stable, unguessable code for (workspace, module, token): r+<code>@<inbound domain>. */
export function replyCode(workspaceId: string, moduleId: string, token: string): string {
  return createHmac("sha256", config.secretKey()).update(`reply|${workspaceId}|${moduleId}|${token}`).digest("hex").slice(0, 24);
}

async function rememberReplyAddress(code: string, workspaceId: string, moduleId: string, token: string) {
  await sql()`insert into one.inbound_addresses (code, workspace_id, module_id, token) values (${code}, ${workspaceId}, ${moduleId}, ${token})
    on conflict (code) do nothing`;
}

export function emailProvider(workspaceId: string, moduleId: string, personId: string | null = null): EmailProvider {
  const pending = new Map<string, string>(); // code -> token, persisted on send (and best-effort right away)
  return {
    async send(msg) {
      const trust = await sendTrust(workspaceId);
      if (!trust.ok) return { ok: false, status: "failed", error: trust.error };
      // Caps count recipients, not calls. Young workspaces (< 7 days) share their own platform bucket and a
      // per-owner cap across all their workspaces, so new sign-ups cannot use up everyone's hourly email.
      const n = Math.max(1, msg.to.length);
      if (!(await rateLimit(`email:${workspaceId}`, trust.dailyCap, 86400, n)))
        return { ok: false, status: "failed", error: "Daily email limit reached for this workspace" };
      if (trust.young && trust.ownerId && !(await rateLimit(`email:owner:${trust.ownerId}`, NEW_OWNER_EMAIL_DAILY_CAP, 86400, n)))
        return { ok: false, status: "failed", error: "Daily email limit reached for new workspaces on this account" };
      if (!(await rateLimit(trust.young ? "email:platform:young" : "email:platform", trust.young ? PLATFORM_YOUNG_EMAIL_HOURLY_CAP : PLATFORM_EMAIL_HOURLY_CAP, 3600, n)))
        return { ok: false, status: "failed", error: "Email is busy right now. Try again in an hour." };
      // Persist reply addresses used anywhere in this message (reply-to, headers, body) before it leaves.
      const hay = `${msg.replyTo ?? ""} ${Object.values(msg.headers ?? {}).join(" ")} ${msg.text} ${msg.html ?? ""}`.toLowerCase();
      for (const [code, token] of pending) if (hay.includes(`r+${code}@`)) await rememberReplyAddress(code, workspaceId, moduleId, token);
      if (msg.sendAs === "me") {
        const p = await personSender(workspaceId, personId);
        return sendEmailRaw(workspaceId, msg, moduleId, p.sender, p.fallback);
      }
      return sendEmailRaw(workspaceId, msg, moduleId);
    },
    replyAddress(token) {
      const code = replyCode(workspaceId, moduleId, token);
      pending.set(code, token);
      void rememberReplyAddress(code, workspaceId, moduleId, token).catch(() => undefined);
      return `r+${code}@${inboundDomain()}`;
    },
  };
}
