/** Templates, sequences, enrollments, the scheduler tick, manual sends, inbound replies, delivery feedback. */
import type { ModuleContext, OneEvent, Sql } from "@one/contract";
import {
  advance, decideStep, endOnEvent, isAutoReply, matchReply, renderTemplate, startEnrollment, tokenFromBytes, validateSteps,
  validateWindow, type ContactReach, type ReplyIndex, type Enrollment, type SendWindow, type SequenceConfig, type StepChannel,
} from "../domain/index.ts";
import { badRequest, conflict, HttpError, notFound, oneOf, optInt, optStr, optUuid, str, uuid } from "./http.ts";
import { canSee, caps, P, requireEditOf, seesUnowned } from "./perm.ts";
import { editDenied } from "../domain/access.ts";
import { oneToOneEmailWarning } from "../domain/consent.ts";
import { SEND_LIMITS } from "../domain/messaging.ts";
import { contactName, optOut, type Row } from "./records.ts";

const CHANNELS = ["email", "sms", "telegram"] as const;
type Channel = (typeof CHANNELS)[number];

export function newToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return tokenFromBytes(b);
}

// ── Templates ───────────────────────────────────────────────────────────────────────────────────

export async function listTemplates(ctx: ModuleContext, kind?: string | null) {
  ctx.requirePermission(P.view);
  return ctx.db.tx((sql) => sql<Row>`select * from one_crm.templates where archived_at is null ${kind ? sql`and kind = ${kind}` : sql``} order by kind, name` as unknown as Promise<Row[]>);
}

export async function saveTemplate(ctx: ModuleContext, b: Record<string, unknown>) {
  const kind = oneOf(b.kind, ["email", "sms", "telegram", "agreement"] as const, "kind");
  ctx.requirePermission(kind === "agreement" ? P.agrEdit : P.seqManage);
  const name = str(b.name, "Name", 120);
  const subject = kind === "email" ? optStr(b.subject, 300) : null;
  const body = str(b.body, "Body", 100_000);
  const id = optUuid(b.id, "id");
  return ctx.db.tx(async (sql) => {
    const [t] = id
      ? await sql<Row>`update one_crm.templates set name = ${name}, subject = ${subject}, body = ${body}, updated_at = now() where id = ${id} and archived_at is null returning *`
      : await sql<Row>`insert into one_crm.templates (workspace_id, kind, name, subject, body) values (one.current_workspace_id(), ${kind}, ${name}, ${subject}, ${body}) returning *`;
    if (!t) throw notFound("Template not found.");
    await ctx.audit.log({ action: "crm.template.saved", targetType: "template", targetId: t.id });
    return t;
  });
}

export async function archiveTemplate(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.seqManage);
  return ctx.db.tx(async (sql) => {
    const [t] = await sql<Row>`update one_crm.templates set archived_at = now() where id = ${id} returning id`;
    if (!t) throw notFound("Template not found.");
    await ctx.audit.log({ action: "crm.template.archived", targetType: "template", targetId: id });
    return { ok: true };
  });
}

// ── Merge data + rendering ──────────────────────────────────────────────────────────────────────

async function mergeData(ctx: ModuleContext, sql: Sql, contactId: string | null, dealId: string | null, extra: Record<string, unknown> = {}) {
  const business = await ctx.business();
  const data: Record<string, unknown> = { workspace: { name: business.name }, sender: { name: business.defaultFromName ?? business.name }, ...extra };
  if (contactId) {
    const [c] = await sql<Row>`select * from one_crm.contacts where id = ${contactId}`;
    if (c) {
      data.contact = { first_name: c.first_name, last_name: c.last_name, full_name: contactName(c), email: c.email, phone: c.phone, title: c.title };
      if (c.company_id) {
        const [co] = await sql<Row>`select name, domain, website from one_crm.companies where id = ${c.company_id}`;
        if (co) data.company = co;
      }
    }
  }
  if (dealId) {
    const [d] = await sql<Row>`select title, amount_cents, currency, expected_close_on from one_crm.deals where id = ${dealId}`;
    if (d) data.deal = { title: d.title, amount: d.amount_cents == null ? null : `${(Number(d.amount_cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} ${d.currency}`, expected_close_on: d.expected_close_on };
  }
  return { data, business };
}

/** Mail apps POST one-click unsubscribes (RFC 8058); the page link is for people, the API route takes the POST. */
function oneClickUrl(pageUrl: string): string {
  const u = new URL(pageUrl);
  u.pathname = u.pathname.replace(/^\/p\//, "/api/public/");
  return u.toString();
}

function unsubscribeUrl(ctx: ModuleContext, contactId: string, channel: Channel) {
  return ctx.publicHref("unsubscribe", ctx.tokens.sign({ c: contactId, ch: channel }, { scope: "unsub", expiresInSeconds: 60 * 60 * 24 * 365 * 2 }));
}

function emailFooter(text: string, unsub: string, postal: string | null) {
  return `${text.trimEnd()}\n\n--\n${postal ? `${postal}\n` : ""}Unsubscribe: ${unsub}\n`;
}

function textToHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc(text).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</p>`).join("\n");
}

interface SendInput {
  channel: Channel; contactId: string; dealId: string | null; enrollmentId: string | null; stepPosition: number | null;
  subject: string | null; body: string; idempotencyKey: string; replyToken: string | null; inReplyTo: string | null; senderName: string | null;
  /** Called as soon as the provider accepted the message, before anything else in the transaction can fail. */
  onAccepted?: () => void;
}

/** Render + send one message and record it. Opt-outs and missing addresses are refused here as a last guard. */
async function sendOne(ctx: ModuleContext, sql: Sql, i: SendInput): Promise<Row> {
  const [c] = await sql<Row>`select * from one_crm.contacts where id = ${i.contactId} and deleted_at is null`;
  if (!c) throw notFound("Contact not found.");
  const optedOut = i.channel === "email" ? c.email_opt_out_at : i.channel === "sms" ? c.sms_opt_out_at : c.telegram_opt_out_at;
  if (optedOut) throw new HttpError(409, `${contactName(c)} unsubscribed from ${i.channel === "email" ? "email" : i.channel === "sms" ? "text messages" : "Telegram"}. Nothing was sent.`);
  const [prev] = await sql<Row>`select * from one_crm.messages where idempotency_key = ${i.idempotencyKey}`;
  if (prev && prev.contact_id !== i.contactId) throw conflict("That idempotency key was already used for another message.");
  if (prev && prev.status !== "failed") return prev;

  const { data, business } = await mergeData(ctx, sql, i.contactId, i.dealId, { links: { unsubscribe: unsubscribeUrl(ctx, i.contactId, i.channel) } });
  const body = renderTemplate(i.body, data).text;
  const subject = i.subject ? renderTemplate(i.subject, data, { singleLine: true }).text : null;
  let to = "", result: { ok: boolean; status: string; messageId?: string; error?: string; id?: string };
  if (i.channel === "email") {
    if (!c.email) throw badRequest("This contact has no email address.");
    to = c.email;
    const unsub = unsubscribeUrl(ctx, i.contactId, "email");
    const text = emailFooter(body, unsub, business.postalAddress);
    const headers: Record<string, string> = {
      "List-Unsubscribe": `<${oneClickUrl(unsub)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click", "X-Entity-Ref-ID": i.idempotencyKey,
    };
    if (i.inReplyTo) { headers["In-Reply-To"] = i.inReplyTo; headers.References = i.inReplyTo; }
    result = await ctx.integrations.email.send({
      to: [c.email], subject: subject || "(no subject)", text, html: textToHtml(text),
      replyTo: i.replyToken ? ctx.integrations.email.replyAddress(i.replyToken) : business.replyTo ?? undefined,
      fromName: i.senderName ?? business.defaultFromName ?? business.name, headers, idempotencyKey: i.idempotencyKey,
      tags: { module: "crm", ...(i.enrollmentId ? { enrollment: i.enrollmentId } : {}) },
    });
  } else if (i.channel === "sms") {
    if (!c.phone) throw badRequest("This contact has no phone number.");
    to = c.phone;
    result = await ctx.integrations.sms.send({ to: c.phone, body: `${body}\nReply STOP to opt out.`, idempotencyKey: i.idempotencyKey });
  } else {
    if (!c.telegram_chat_id) throw badRequest("This contact hasn't connected Telegram yet.");
    to = c.telegram_chat_id;
    result = await ctx.integrations.telegram.send({ chatId: c.telegram_chat_id, text: body, idempotencyKey: i.idempotencyKey });
  }
  const status = result.status === "sent" ? "sent" : result.status === "suppressed" ? "suppressed" : "failed";
  if (status !== "failed") i.onAccepted?.();
  const threadKey = i.channel === "email" ? (i.inReplyTo ?? result.messageId ?? null) : i.channel === "sms" ? `sms:${to}` : `telegram:${to}`;
  const values = {
    workspace_id: ctx.workspace.id, channel: i.channel, direction: "out", contact_id: i.contactId, deal_id: i.dealId, enrollment_id: i.enrollmentId,
    step_position: i.stepPosition, thread_key: threadKey, provider_message_id: result.messageId ?? null, in_reply_to: i.inReplyTo,
    to_addr: to, subject, body_text: body, status, error: result.ok ? null : result.error ?? "Send failed", sent_by: ctx.triggeredBy ?? ctx.principal.id,
    sent_at: new Date(), idempotency_key: i.idempotencyKey,
  };
  const [m] = prev
    ? await sql<Row>`update one_crm.messages set ${sql(values, ...Object.keys(values)) as any} where id = ${prev.id} returning *`
    : await sql<Row>`insert into one_crm.messages ${sql(values) as any} returning *`;
  if (status !== "failed") {
    await sql`insert into one_crm.activities (workspace_id, type, subject, contact_id, deal_id, message_id) values (one.current_workspace_id(), ${i.channel}, ${subject ?? body.slice(0, 120)}, ${i.contactId}, ${i.dealId}, ${m!.id})`;
    await sql`update one_crm.contacts set last_activity_at = now() where id = ${i.contactId}`;
    await ctx.events.publish("crm.message.sent", { messageId: m!.id, channel: i.channel, contactId: i.contactId, enrollmentId: i.enrollmentId });
  }
  await ctx.realtime.publish("crm:records", { type: "message", id: m!.id, contactId: i.contactId });
  return m!;
}

/** One-off message from a record page (or an agent). */
export async function sendMessage(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.send);
  const channel = oneOf(b.channel, CHANNELS, "channel", "email");
  const contactId = uuid(b.contactId, "contactId");
  const body = str(b.body, "Message", 50_000);
  const subject = channel === "email" ? str(b.subject, "Subject", 300) : null;
  if (!(await ctx.rateLimit(`send:${ctx.principal.id}`, 200, 3600))) throw new HttpError(429, "Too many messages this hour. Try again later.");
  // per-person daily cap on one-off messages (sequences have their own caps in core).
  if (!(await ctx.rateLimit(`send-day:${ctx.principal.id}`, SEND_LIMITS.messagesPerDay, 86_400))) throw new HttpError(429, "You've reached today's limit for one-off messages. Try again tomorrow.");
  return ctx.db.tx(async (sql) => {
    const [c] = await sql<Row>`select owner_id, consent_basis, email_opt_out_at, first_name, last_name, email from one_crm.contacts where id = ${contactId} and deleted_at is null`;
    if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
    // Same rule as the UI composer's warning, for API and agent callers (checker M3): allowed, but said back.
    const noPermission = channel === "email" ? oneToOneEmailWarning({ consentBasis: c.consent_basis, emailOptedOut: !!c.email_opt_out_at, name: contactName(c) }) : null;
    const linkDeal = optUuid(b.dealId, "dealId");
    if (linkDeal) {
      const [d] = await sql<Row>`select owner_id from one_crm.deals where id = ${linkDeal} and deleted_at is null`;
      if (!d || !canSee(ctx, d.owner_id)) throw notFound("Deal not found.");
    }
    let inReplyTo: string | null = null;
    const replyTo = optUuid(b.replyToMessageId, "replyToMessageId");
    if (replyTo) {
      const [m] = await sql<Row>`select m.provider_message_id, m.thread_key, m.assignee_id, m.contact_id, c.owner_id from one_crm.messages m left join one_crm.contacts c on c.id = m.contact_id where m.id = ${replyTo}`;
      if (!m || m.contact_id !== contactId || !canHandleReply(ctx, m)) throw notFound("Message not found.");
      inReplyTo = m?.provider_message_id ?? m?.thread_key ?? null;
      await sql`update one_crm.messages set inbox_state = 'done' where id = ${replyTo} and direction = 'in'`;
    }
    const m = await sendOne(ctx, sql, {
      channel, contactId, dealId: optUuid(b.dealId, "dealId"), enrollmentId: null, stepPosition: null, subject, body,
      idempotencyKey: `manual:${ctx.principal.id}:${optStr(b.idempotencyKey, 200) ?? newToken()}`, replyToken: null, inReplyTo, senderName: ctx.principal.name,
    });
    await ctx.audit.log({ action: "crm.message.sent", targetType: "message", targetId: m.id, data: { channel, status: m.status, ...(noPermission ? { noPermission: true } : {}) } });
    if (m.status === "failed") throw new HttpError(502, `Not sent: ${m.error ?? "the provider refused it"}.`);
    return noPermission ? { ...m, notice: noPermission.note } : m;
  });
}

// ── Sequences ───────────────────────────────────────────────────────────────────────────────────

export async function listSequences(ctx: ModuleContext) {
  ctx.requirePermission(P.view);
  return ctx.db.tx((sql) => sql<Row>`select s.*,
      (select count(*)::int from one_crm.sequence_steps st where st.sequence_id = s.id) as steps,
      (select count(*)::int from one_crm.enrollments e where e.sequence_id = s.id and e.status = 'active') as active,
      (select count(*)::int from one_crm.enrollments e where e.sequence_id = s.id and e.status = 'replied') as replied,
      (select count(*)::int from one_crm.enrollments e where e.sequence_id = s.id) as enrolled
    from one_crm.sequences s where s.status <> 'archived' order by s.created_at desc` as unknown as Promise<Row[]>);
}

export async function getSequence(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.view);
  return ctx.db.tx(async (sql) => {
    const [s] = await sql<Row>`select * from one_crm.sequences where id = ${id}`;
    if (!s) throw notFound("Sequence not found.");
    const steps = await sql<Row>`select * from one_crm.sequence_steps where sequence_id = ${id} order by position`;
    const me = ctx.can(P.viewAll) ? null : ctx.principal.id;
    const enrollments = await sql<Row>`select e.*, c.first_name, c.last_name, c.email from one_crm.enrollments e join one_crm.contacts c on c.id = e.contact_id where e.sequence_id = ${id}
      ${me ? sql`and (c.owner_id = ${me} or e.enrolled_by = ${me}${seesUnowned(ctx) ? sql` or c.owner_id is null` : sql``})` : sql``} order by e.enrolled_at desc limit 500`;
    const stats = await sql<Row>`select step_position, count(*) filter (where direction = 'out' and status in ('sent','suppressed'))::int as sent,
        count(*) filter (where status = 'bounced')::int as bounced from one_crm.messages where enrollment_id in (select id from one_crm.enrollments where sequence_id = ${id}) group by step_position`;
    return { sequence: s, steps, enrollments, stats };
  });
}

export async function saveSequence(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.seqManage);
  const name = str(b.name, "Name", 120);
  const w = (b.sendWindow ?? { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", tz: "contact" }) as SendWindow;
  const wErr = validateWindow({ days: Array.isArray(w.days) ? w.days.map(Number) : [], start: String(w.start ?? ""), end: String(w.end ?? ""), tz: String(w.tz ?? "contact") });
  if (wErr.length) throw badRequest(`Send window: ${wErr.join(", ")}.`);
  const window = { days: w.days.map(Number), start: w.start, end: w.end, tz: w.tz };
  const dailyCap = optInt(b.dailyCap, "dailyCap", 0, 10000) ?? 100;
  const stopOnReply = b.stopOnReply !== false;
  const rawSteps = Array.isArray(b.steps) ? (b.steps as Record<string, unknown>[]) : [];
  if (rawSteps.length === 0) throw badRequest("Add at least one step.");
  if (rawSteps.length > 20) throw badRequest("Up to 20 steps.");
  const steps = rawSteps.map((s, i) => {
    const channel = oneOf(s.channel, ["email", "sms", "telegram", "task"] as const, "step channel", "email") as StepChannel;
    const body = optStr(s.body, 50_000);
    const templateId = optUuid(s.templateId, "templateId");
    if (!body && !templateId) throw badRequest(`Step ${i + 1} needs a message.`);
    return { position: i, channel, delayMinutes: optInt(s.delayMinutes, "delay", 0, 60 * 24 * 365) ?? (i === 0 ? 0 : 60 * 24 * 2), subject: optStr(s.subject, 300), body, templateId };
  });
  if (steps.some((s) => s.channel === "email" && !s.subject && !s.templateId)) throw badRequest("Email steps need a subject.");
  const errs = validateSteps(steps);
  if (errs.length) throw badRequest(errs.join(", "));
  const id = optUuid(b.id, "id");
  return ctx.db.tx(async (sql) => {
    let sid = id;
    if (sid) {
      const [s] = await sql<Row>`update one_crm.sequences set name = ${name}, send_window = ${sql.json(window) as any}, daily_cap = ${dailyCap}, stop_on_reply = ${stopOnReply}, sender_name = ${optStr(b.senderName, 100)}, updated_at = now() where id = ${sid} returning id`;
      if (!s) throw notFound("Sequence not found.");
      await sql`delete from one_crm.sequence_steps where sequence_id = ${sid}`;
    } else {
      const [s] = await sql<Row>`insert into one_crm.sequences (workspace_id, name, send_window, daily_cap, stop_on_reply, sender_name) values (one.current_workspace_id(), ${name}, ${sql.json(window) as any}, ${dailyCap}, ${stopOnReply}, ${optStr(b.senderName, 100)}) returning id`;
      sid = s!.id;
    }
    for (const s of steps) {
      await sql`insert into one_crm.sequence_steps (workspace_id, sequence_id, position, channel, delay_minutes, template_id, subject, body) values (one.current_workspace_id(), ${sid}, ${s.position}, ${s.channel}, ${s.delayMinutes}, ${s.templateId}, ${s.subject}, ${s.body})`;
    }
    // enrollments past the new last step complete on next tick (decideStep -> end completed)
    await ctx.audit.log({ action: "crm.sequence.saved", targetType: "sequence", targetId: sid! });
    return { id: sid };
  });
}

export async function setSequenceStatus(ctx: ModuleContext, id: string, status: string) {
  uuid(id, "id");
  ctx.requirePermission(P.seqManage);
  const st = oneOf(status, ["active", "paused", "archived"] as const, "status");
  return ctx.db.tx(async (sql) => {
    if (st === "active") {
      const [n] = await sql<Row>`select count(*)::int as n from one_crm.sequence_steps where sequence_id = ${id}`;
      if (!n || n.n === 0) throw badRequest("Add steps before turning it on.");
    }
    const [s] = await sql<Row>`update one_crm.sequences set status = ${st}, updated_at = now() where id = ${id} returning *`;
    if (!s) throw notFound("Sequence not found.");
    if (st === "archived") await sql`update one_crm.enrollments set status = 'stopped', ended_at = now(), end_reason = 'sequence archived', next_run_at = null where sequence_id = ${id} and status in ('active','paused')`;
    await ctx.audit.log({ action: `crm.sequence.${st}`, targetType: "sequence", targetId: id });
    if (st === "active") await ctx.jobs.enqueue("crm.sequences.tick", {}, { key: "tick" });
    return s;
  });
}

export async function enroll(ctx: ModuleContext, b: Record<string, unknown>, sqlIn?: Sql) {
  ctx.requirePermission(P.seqEnroll);
  const sequenceId = uuid(b.sequenceId, "sequenceId");
  const ids = (Array.isArray(b.contactIds) ? b.contactIds : [b.contactId]).filter(Boolean).map((x) => uuid(x, "contactId"));
  if (ids.length === 0) throw badRequest("Pick contacts to add.");
  if (ids.length > 1000) throw badRequest("Add up to 1,000 contacts at a time.");
  const dealId = optUuid(b.dealId, "dealId");
  const run = async (sql: Sql) => {
    const [s] = await sql<Row>`select * from one_crm.sequences where id = ${sequenceId} and status <> 'archived'`;
    if (!s) throw notFound("Sequence not found.");
    const steps = await sql<Row>`select position, channel, delay_minutes from one_crm.sequence_steps where sequence_id = ${sequenceId} order by position`;
    const start = startEnrollment({ steps: steps.map((x) => ({ position: x.position, channel: x.channel, delayMinutes: x.delay_minutes })) }, new Date());
    const out = { enrolled: 0, skipped: [] as { contactId: string; reason: string }[] };
    for (const cid of ids) {
      const [c] = await sql<Row>`select id, owner_id, email, email_opt_out_at, sms_opt_out_at, telegram_opt_out_at from one_crm.contacts where id = ${cid} and deleted_at is null`;
      if (!c || !canSee(ctx, c.owner_id)) { out.skipped.push({ contactId: cid, reason: "not found" }); continue; }
      if (editDenied(caps(ctx), c.owner_id)) { out.skipped.push({ contactId: cid, reason: c.owner_id ? "owned by someone else" : "no owner yet: assign it to yourself first" }); continue; }
      const firstChannel = steps[0]?.channel;
      if (firstChannel === "email" && c.email_opt_out_at) { out.skipped.push({ contactId: cid, reason: "unsubscribed" }); continue; }
      if (firstChannel === "email" && !c.email) { out.skipped.push({ contactId: cid, reason: "no email" }); continue; }
      const [e] = await sql<Row>`insert into one_crm.enrollments (workspace_id, sequence_id, contact_id, deal_id, status, current_position, next_run_at, reply_token)
        values (one.current_workspace_id(), ${sequenceId}, ${cid}, ${dealId}, ${start.status}, ${start.currentPosition}, ${start.nextRunAt}, ${newToken()})
        on conflict (workspace_id, sequence_id, contact_id) where status in ('active','paused') do nothing returning id`;
      if (!e) { out.skipped.push({ contactId: cid, reason: "already in this sequence" }); continue; }
      out.enrolled++;
    }
    await ctx.audit.log({ action: "crm.sequence.enrolled", targetType: "sequence", targetId: sequenceId, data: { enrolled: out.enrolled, skipped: out.skipped.length } });
    if (out.enrolled && s.status === "active") await ctx.jobs.enqueue("crm.sequences.tick", {}, { key: "tick" });
    return out;
  };
  return sqlIn ? run(sqlIn) : ctx.db.tx(run);
}

export async function setEnrollmentStatus(ctx: ModuleContext, id: string, action: string) {
  uuid(id, "id");
  ctx.requirePermission(P.seqEnroll);
  const a = oneOf(action, ["pause", "resume", "stop"] as const, "action");
  return ctx.db.tx(async (sql) => {
    const [e] = await sql<Row>`select e.*, c.owner_id from one_crm.enrollments e left join one_crm.contacts c on c.id = e.contact_id where e.id = ${id} for update of e`;
    if (!e || !(canSee(ctx, e.owner_id) || e.enrolled_by === ctx.principal.id)) throw notFound("Enrollment not found.");
    if (e.enrolled_by !== ctx.principal.id) requireEditOf(ctx, e.owner_id); // W2 checker M6
    const status = a === "pause" ? (e.status === "active" ? "paused" : e.status) : a === "resume" ? (e.status === "paused" ? "active" : e.status) : (["active", "paused"].includes(e.status) ? "stopped" : e.status);
    const next = a === "resume" && e.next_run_at && new Date(e.next_run_at) < new Date() ? new Date() : e.next_run_at;
    const [u] = await sql<Row>`update one_crm.enrollments set status = ${status}, next_run_at = ${status === "stopped" ? null : next}, ended_at = ${status === "stopped" ? new Date() : null}, end_reason = ${status === "stopped" ? "stopped by " + ctx.principal.name : null} where id = ${id} returning *`;
    await ctx.audit.log({ action: `crm.enrollment.${a}`, targetType: "enrollment", targetId: id });
    if (status === "stopped") await ctx.events.publish("crm.enrollment.ended", { enrollmentId: id, sequenceId: e.sequence_id, contactId: e.contact_id, status });
    return u!;
  });
}

// ── Scheduler tick ──────────────────────────────────────────────────────────────────────────────

const BATCH = 50;

/** Cron + on-demand: run due enrollment steps. Each enrollment in its own short transaction. */
export async function tick(ctx: ModuleContext, now = new Date()) {
  const sys = await ctx.elevate("sequence scheduler");
  const business = await sys.business();
  const due = await sys.db.tx((sql) => sql<Row>`select e.id from one_crm.enrollments e join one_crm.sequences s on s.id = e.sequence_id
    where e.status = 'active' and s.status = 'active' and (e.next_run_at is null or e.next_run_at <= ${now}) order by e.next_run_at nulls first limit ${BATCH}`);
  let processed = 0;
  for (const { id } of due) {
    const accepted = { position: null as number | null };
    try {
      await sys.db.tx((sql) => runEnrollment(sys, sql, id, now, business.timezone || "UTC", accepted));
      processed++;
    } catch (err) {
      await sys.db.tx(async (sql) => {
        const [e] = await sql<Row>`select * from one_crm.enrollments where id = ${id} and status = 'active' for update`;
        if (!e) return;
        if (accepted.position !== null && e.current_position === accepted.position) {
          // The provider already took this step; retrying would only resend it once core's 1-day dedupe lapses. Move on.
          const steps = await sql<Row>`select position, channel, delay_minutes from one_crm.sequence_steps where sequence_id = ${e.sequence_id} order by position`;
          const x = advance({ steps: steps.map((s) => ({ position: s.position, channel: s.channel, delayMinutes: s.delay_minutes })) },
            { id, status: e.status, currentPosition: e.current_position, nextRunAt: e.next_run_at }, now);
          const ended = x.status !== "active";
          await sql`update one_crm.enrollments set status = ${x.status}, current_position = ${x.currentPosition}, next_run_at = ${x.nextRunAt}, ended_at = ${ended ? now : null}, end_reason = ${ended ? "finished" : null} where id = ${id}`;
          if (ended) await sys.events.publish("crm.enrollment.ended", { enrollmentId: id, sequenceId: e.sequence_id, contactId: e.contact_id, status: x.status });
        } else if (!e.next_run_at || new Date(e.next_run_at) <= now) {
          // Only push back a step that is still due: a concurrent tick may have advanced it meanwhile.
          await sql`update one_crm.enrollments set next_run_at = ${new Date(now.getTime() + 30 * 60_000)} where id = ${id}`;
        }
        await sys.audit.log({ action: "crm.sequence.step_failed", targetType: "enrollment", targetId: id, data: { error: String((err as Error)?.message ?? err).slice(0, 300), afterSend: accepted.position !== null } });
      });
    }
  }
  if (due.length === BATCH) await sys.jobs.enqueue("crm.sequences.tick", {}, { key: "tick" });
  return { processed };
}

/**
 * One enrollment step under its row lock (skip locked: a concurrent tick skips it, a later tick re-reads the committed
 * row, so no tick can write an older position). The provider send and core's outbox row land on their own connection
 * before this transaction commits, so the position may briefly trail the outbox. If the transaction then fails, tick()
 * advances past the accepted step instead of retrying it (core's dedupe on the idempotency key only lasts a day).
 */
async function runEnrollment(ctx: ModuleContext, sql: Sql, id: string, now: Date, fallbackTz: string, accepted: { position: number | null }) {
  const [e] = await sql<Row>`select * from one_crm.enrollments where id = ${id} and status = 'active' for update skip locked`;
  if (!e) return;
  const [s] = await sql<Row>`select * from one_crm.sequences where id = ${e.sequence_id}`;
  const steps = await sql<Row>`select * from one_crm.sequence_steps where sequence_id = ${e.sequence_id} order by position`;
  const [c] = await sql<Row>`select * from one_crm.contacts where id = ${e.contact_id}`;
  const [{ n }] = (await sql<Row>`select count(*)::int as n from one_crm.messages m join one_crm.enrollments x on x.id = m.enrollment_id
    where x.sequence_id = ${e.sequence_id} and m.direction = 'out' and m.status in ('sent','suppressed') and m.sent_at >= date_trunc('day', ${now}::timestamptz)`) as [Row];
  const seq: SequenceConfig = {
    id: s!.id, status: s!.status, sendWindow: s!.send_window, dailyCap: s!.daily_cap, stopOnReply: s!.stop_on_reply, fallbackTz,
    steps: steps.map((x) => ({ position: x.position, channel: x.channel, delayMinutes: x.delay_minutes })),
  };
  const en: Enrollment = { id: e.id, status: e.status, currentPosition: e.current_position, nextRunAt: e.next_run_at ? new Date(e.next_run_at) : null };
  const reach: ContactReach = {
    timezone: c?.timezone, email: c?.email, phone: c?.phone, telegramChatId: c?.telegram_chat_id,
    emailOptOutAt: c?.email_opt_out_at, smsOptOutAt: c?.sms_opt_out_at, telegramOptOutAt: c?.telegram_opt_out_at, deletedAt: c ? c.deleted_at : now,
  };
  const d = decideStep({ sequence: seq, enrollment: en, contact: reach, now, sentTodayForSequence: n });
  const save = async (x: Enrollment, endReason?: string) => {
    const ended = !["active", "paused"].includes(x.status);
    await sql`update one_crm.enrollments set status = ${x.status}, current_position = ${x.currentPosition}, next_run_at = ${x.nextRunAt}, ended_at = ${ended ? now : null}, end_reason = ${endReason ?? null} where id = ${id}`;
    if (ended) await ctx.events.publish("crm.enrollment.ended", { enrollmentId: id, sequenceId: e.sequence_id, contactId: e.contact_id, status: x.status });
  };
  switch (d.kind) {
    case "noop": return;
    case "wait": await save({ ...en, nextRunAt: d.until }); return;
    case "end": await save({ ...en, status: d.status, nextRunAt: null }, d.reason); return;
    case "skip_step": {
      await sql`insert into one_crm.activities (workspace_id, type, subject, contact_id, idempotency_key) values (one.current_workspace_id(), 'system', ${`Sequence step ${d.step.position + 1} skipped (${d.reason === "unreachable" ? "no address for this channel" : "not on the allow-list"})`}, ${e.contact_id}, ${`skip:${d.step.position}:${id}`}) on conflict do nothing`;
      const x = advance(seq, en, now); await save(x, x.status === "completed" ? "finished" : undefined); return;
    }
    case "create_task": {
      const step = steps.find((x) => x.position === d.step.position)!;
      await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id, deal_id, assignee_id, due_at, idempotency_key)
        values (one.current_workspace_id(), 'task', ${step.subject ?? `Follow up with ${contactName(c!)}`}, ${step.body}, ${e.contact_id}, ${e.deal_id}, ${e.enrolled_by ?? c!.owner_id}, ${now}, ${d.idempotencyKey})
        on conflict do nothing`;
      const x = advance(seq, en, now); await save(x, x.status === "completed" ? "finished" : undefined); return;
    }
    case "send": {
      const step = steps.find((x) => x.position === d.step.position)!;
      let subject: string | null = step.subject, body: string | null = step.body;
      if (step.template_id && (!body || (d.channel === "email" && !subject))) {
        const [t] = await sql<Row>`select subject, body from one_crm.templates where id = ${step.template_id}`;
        subject = subject ?? t?.subject ?? null; body = body ?? t?.body ?? null;
      }
      if (!body) { await save({ ...en, status: "failed", nextRunAt: null }, `step ${d.step.position + 1} has no message`); return; }
      if (d.channel === "email" && e.last_message_id && subject && !/^re:/i.test(subject)) subject = `Re: ${subject}`;
      const m = await sendOne(ctx, sql, {
        channel: d.channel, contactId: e.contact_id, dealId: e.deal_id, enrollmentId: id, stepPosition: d.step.position,
        subject, body, idempotencyKey: d.idempotencyKey, replyToken: e.reply_token, inReplyTo: d.channel === "email" ? e.last_message_id : null, senderName: s!.sender_name,
        onAccepted: () => { accepted.position = d.step.position; },
      });
      if (m.status === "failed") { await save({ ...en, nextRunAt: new Date(now.getTime() + 60 * 60_000) }); return; }
      const x = advance(seq, en, now);
      await save(x, x.status === "completed" ? "finished" : undefined);
      if (d.channel === "email" && m.provider_message_id && !e.last_message_id) await sql`update one_crm.enrollments set last_message_id = ${m.provider_message_id} where id = ${id}`;
      return;
    }
  }
}

// ── Inbound replies + delivery feedback (core events) ───────────────────────────────────────────

export async function handleInbound(ev: OneEvent<"core.channel.inbound">, ctx: ModuleContext) {
  const p = ev.payload;
  // CONTRACT v1: a token is ours only when core attributes the message to crm; a null module means the sender typed it.
  const token = p.module === "crm" ? p.token ?? null : null;
  const sys = await ctx.elevate("inbound message");
  await sys.db.tx(async (sql) => {
    const [dupe] = await sql<Row>`select id from one_crm.messages where idempotency_key = ${`inbound:${ev.id}`}`;
    if (dupe) return;
    // preload candidates (the matcher is pure + sync)
    const tokenEn = token ? (await sql<Row>`select id, contact_id from one_crm.enrollments where reply_token = ${token}`)[0] : undefined;
    const fromEmail = p.channel === "email" ? p.from.trim().replace(/^.*<([^>]+)>.*$/, "$1").toLowerCase() : null;
    const byEmail = fromEmail ? (await sql<Row>`select id from one_crm.contacts where email = ${fromEmail} and deleted_at is null`)[0] : undefined;
    const ids = [p.headers["In-Reply-To"] ?? p.headers["in-reply-to"], ...(p.headers.References ?? p.headers.references ?? "").split(/\s+/)].filter(Boolean).map((x) => x!.replace(/^<|>$/g, ""));
    const outs = ids.length ? await sql<Row>`select enrollment_id, contact_id, thread_key, provider_message_id from one_crm.messages where provider_message_id = any(${ids})` : [];
    const phone = p.channel === "sms" ? p.from.replace(/[^\d+]/g, "") : null;
    const byPhone = phone ? (await sql<Row>`select id from one_crm.contacts where phone = ${phone} and deleted_at is null`)[0] : undefined;
    const byChat = p.channel === "telegram" && p.chatId ? (await sql<Row>`select id from one_crm.contacts where telegram_chat_id = ${p.chatId} and deleted_at is null`)[0] : undefined;
    const active = new Map<string, string>();
    for (const cid of [byEmail?.id, byPhone?.id, byChat?.id].filter(Boolean) as string[]) {
      const [x] = await sql<Row>`select e.id from one_crm.enrollments e where e.contact_id = ${cid} and e.status = 'active' order by e.enrolled_at desc limit 1`;
      if (x) active.set(cid, x.id);
    }
    const ix: ReplyIndex = {
      enrollmentByToken: (t) => (tokenEn && t === token ? tokenEn.id : null),
      outboundByMessageId: (id) => { const o = outs.find((x) => x.provider_message_id === id); return o ? { enrollmentId: o.enrollment_id, contactId: o.contact_id, threadKey: o.thread_key ?? id } : null; },
      contactByEmail: () => byEmail?.id ?? null,
      contactByPhone: () => byPhone?.id ?? null,
      contactByTelegramChat: () => byChat?.id ?? null,
      activeEnrollmentFor: (cid) => active.get(cid) ?? null,
    };
    const toList = [p.to, p.headers["Delivered-To"] ?? ""].filter(Boolean);
    // token from core payload takes precedence over parsing addresses
    const match = matchReply({ channel: p.channel, to: token ? [`reply+${token}@x`] : toList, from: p.from, inReplyTo: ids[0] ?? null, references: ids.slice(1), telegramChatId: p.chatId }, ix);
    let contactId = match.contactId ?? tokenEn?.contact_id ?? null;
    const enrollmentId = match.enrollmentId;

    // Telegram /start <token>: connect a contact's chat (random single-use token stored on the contact)
    if (p.channel === "telegram" && token && p.chatId && !contactId) {
      const [c] = await sql<Row>`update one_crm.contacts set telegram_chat_id = ${p.chatId}, telegram_link_token = null where telegram_link_token = ${token} and deleted_at is null returning id`;
      if (c) contactId = c.id;
    }
    const auto = isAutoReply(p.headers, p.subject ?? "");
    const [m] = await sql<Row>`insert into one_crm.messages (workspace_id, channel, direction, contact_id, enrollment_id, thread_key, provider_message_id, in_reply_to, from_addr, to_addr, subject, body_text, body_html, status, received_at, inbox_state, idempotency_key, classification)
      values (one.current_workspace_id(), ${p.channel}, 'in', ${contactId}, ${enrollmentId}, ${match.threadKey ?? ids[0] ?? null}, ${p.providerId}, ${ids[0] ?? null}, ${p.from}, ${p.to}, ${p.subject}, ${p.text.slice(0, 100_000)}, ${p.html ? p.html.slice(0, 200_000) : null}, 'received', ${new Date(p.receivedAt)}, ${auto ? "done" : "open"}, ${`inbound:${ev.id}`}, ${auto ? "auto_reply" : null})
      on conflict do nothing returning *`;
    if (!m) return;
    if (contactId) {
      await sql`update one_crm.contacts set last_activity_at = now() where id = ${contactId}`;
      await sql`insert into one_crm.activities (workspace_id, type, subject, contact_id, message_id) values (one.current_workspace_id(), ${p.channel}, ${`Reply: ${(p.subject ?? p.text).slice(0, 120)}`}, ${contactId}, ${m.id})`;
    }
    // STOP / unsubscribe keywords opt the contact out of that channel. Email: only when the reply's first line is the
    // keyword alone (quoted history below it is ignored), so "please don't stop" never unsubscribes anyone.
    const firstLine = p.channel === "email" ? (p.text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "") : p.text;
    const stopWords = p.channel === "email" ? /^\s*(stop|unsubscribe|remove me)[.!]?\s*$/i : /^\s*(stop|unsubscribe|stopall|cancel|end|quit)\s*$/i;
    if (contactId && !auto && stopWords.test(firstLine)) {
      await optOut(sql, sys, contactId, p.channel, `Replied "${p.text.trim().slice(0, 20)}"`, "reply");
    } else if (enrollmentId && !auto) {
      const [e] = await sql<Row>`select e.*, s.stop_on_reply from one_crm.enrollments e join one_crm.sequences s on s.id = e.sequence_id where e.id = ${enrollmentId} for update`;
      if (e) {
        const x = endOnEvent({ stopOnReply: e.stop_on_reply }, { id: e.id, status: e.status, currentPosition: e.current_position, nextRunAt: e.next_run_at }, "replied");
        if (x.status !== e.status) {
          await sql`update one_crm.enrollments set status = 'replied', next_run_at = null, ended_at = now(), end_reason = 'replied' where id = ${e.id}`;
          await sys.events.publish("crm.enrollment.ended", { enrollmentId: e.id, sequenceId: e.sequence_id, contactId: e.contact_id, status: "replied" });
        }
      }
    }
    await sys.realtime.publish("crm:inbox", { id: m.id });
    await sys.events.publish("crm.message.received", { messageId: m.id, channel: p.channel, contactId, enrollmentId });
    if (!auto) {
      const [who] = contactId ? await sql<Row>`select owner_id, first_name, last_name, email, phone from one_crm.contacts where id = ${contactId}` : [];
      const [en] = enrollmentId ? await sql<Row>`select enrolled_by from one_crm.enrollments where id = ${enrollmentId}` : [];
      const [last] = contactId ? await sql<Row>`select sent_by from one_crm.messages where contact_id = ${contactId} and direction = 'out' and sent_by is not null order by created_at desc limit 1` : [];
      const to = [...new Set([who?.owner_id, en?.enrolled_by, last?.sent_by].filter(Boolean))] as string[];
      if (to.length) await sys.notify({ to, kind: "crm.reply_received", groupKey: `crm:inbox`, title: `Reply from ${who ? contactName(who) : p.from}`, body: p.text.slice(0, 200), link: sys.href("inbox", m.id) });
    }
  });
}

export async function handleDelivery(ev: OneEvent<"core.email.delivery">, ctx: ModuleContext) {
  const p = ev.payload;
  if (p.module !== "crm" || (p.status !== "bounced" && p.status !== "complained")) return;
  const sys = await ctx.elevate("email delivery feedback");
  await sys.db.tx(async (sql) => {
    const [m] = await sql<Row>`update one_crm.messages set status = 'bounced', error = ${p.detail ?? p.status} where provider_message_id = ${p.messageId} and (status <> 'bounced' or ${p.status} = 'complained') returning *`;
    if (!m) return;
    if (m.enrollment_id) {
      const [e] = await sql<Row>`update one_crm.enrollments set status = 'bounced', next_run_at = null, ended_at = now(), end_reason = ${p.status} where id = ${m.enrollment_id} and status in ('active','paused') returning *`;
      if (e) await sys.events.publish("crm.enrollment.ended", { enrollmentId: e.id, sequenceId: e.sequence_id, contactId: e.contact_id, status: "bounced" });
    }
    if (p.status === "complained" && m.contact_id) await optOut(sql, sys, m.contact_id, "email", "Marked as spam", "provider");
  });
}

// ── Inbox ───────────────────────────────────────────────────────────────────────────────────────

/** Who may read / act on an inbound reply (checker H2, M6): inbox-all, the contact's owner, the assignee, or anyone for an unowned contact. */
function canHandleReply(ctx: ModuleContext, m: { contact_id?: string | null; owner_id?: string | null; assignee_id?: string | null }): boolean {
  if (!ctx.can(P.view)) return false;
  // Unknown senders (no contact) are inbox-all only (checker N1).
  return ctx.can(P.inboxAll) || (!!m.contact_id && !m.owner_id && seesUnowned(ctx)) || m.owner_id === ctx.principal.id || m.assignee_id === ctx.principal.id;
}

export async function listInbox(ctx: ModuleContext, state: string) {
  ctx.requirePermission(P.view);
  const st = oneOf(state, ["open", "done", "snoozed", "mine"] as const, "state", "open");
  const all = ctx.can(P.inboxAll);
  return ctx.db.tx((sql) => sql<Row>`select m.*, c.first_name, c.last_name, c.email as contact_email, c.owner_id
    from one_crm.messages m left join one_crm.contacts c on c.id = m.contact_id
    where m.direction = 'in'
      ${st === "mine" ? sql`and m.inbox_state = 'open' and (m.assignee_id = ${ctx.principal.id} or c.owner_id = ${ctx.principal.id})` : st === "snoozed" ? sql`and m.inbox_state = 'snoozed'` : sql`and m.inbox_state = ${st === "open" ? "open" : "done"}`}
      ${all ? sql`` : sql`and (c.owner_id = ${ctx.principal.id} or m.assignee_id = ${ctx.principal.id}${seesUnowned(ctx) ? sql` or (m.contact_id is not null and c.owner_id is null)` : sql``})`}
    order by m.received_at desc limit 200` as unknown as Promise<Row[]>);
}

export async function getThread(ctx: ModuleContext, messageId: string) {
  uuid(messageId, "id");
  ctx.requirePermission(P.view);
  return ctx.db.tx(async (sql) => {
    const [m] = await sql<Row>`select m.*, c.owner_id from one_crm.messages m left join one_crm.contacts c on c.id = m.contact_id where m.id = ${messageId}`;
    if (!m || !canHandleReply(ctx, m)) throw notFound("Message not found.");
    const thread = m.contact_id
      ? await sql<Row>`select * from one_crm.messages where contact_id = ${m.contact_id} and channel = ${m.channel} order by coalesce(received_at, sent_at, created_at) desc limit 50`
      : [m];
    const [contact] = m.contact_id ? await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${m.contact_id}` : [];
    return { message: m, thread: thread.reverse(), contact: contact ?? null };
  });
}

export async function setInboxState(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  ctx.requirePermission(P.view);
  if (!ctx.can(P.edit) && !ctx.can(P.inboxAll)) throw new HttpError(403, "You can read replies but not change them."); // view-only guests
  const state = oneOf(b.state, ["open", "done", "snoozed"] as const, "state");
  const until = state === "snoozed" ? new Date(String(b.until ?? Date.now() + 86_400_000)) : null;
  if (until && Number.isNaN(until.getTime())) throw badRequest("Snooze date is not valid.");
  const assigneeId = optUuid(b.assigneeId, "assigneeId");
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<Row>`select m.id, m.assignee_id, m.contact_id, c.owner_id from one_crm.messages m left join one_crm.contacts c on c.id = m.contact_id where m.id = ${id} and m.direction = 'in' for update of m`;
    if (!cur || !canHandleReply(ctx, cur)) throw notFound("Message not found.");
    if (assigneeId && assigneeId !== cur.assignee_id) {
      // Reassigning: inbox-all or the contact's owner; anyone may claim an unowned reply for themselves (checker H2).
      const mayAssign = ctx.can(P.inboxAll) || cur.owner_id === ctx.principal.id || (!!cur.contact_id && !cur.owner_id && assigneeId === ctx.principal.id);
      if (!mayAssign) throw new HttpError(403, "Only the contact's owner or an admin can assign this reply.");
      if (!(await ctx.members()).some((x) => x.principal.id === assigneeId)) throw badRequest("That person isn't in this workspace.");
    }
    const [m] = await sql<Row>`update one_crm.messages set inbox_state = ${state}, snoozed_until = ${until}, assignee_id = coalesce(${assigneeId}, assignee_id) where id = ${id} returning id`;
    if (!m) throw notFound("Message not found.");
    await ctx.audit.log({ action: "crm.inbox.updated", targetType: "message", targetId: id, data: { state } });
    await ctx.realtime.publish("crm:inbox", { id });
    return { ok: true };
  });
}

/** Snoozed replies come back to Open when due (runs with the tick). */
export async function wakeSnoozed(ctx: ModuleContext) {
  const sys = await ctx.elevate("inbox snooze");
  await sys.db.tx((sql) => sql`update one_crm.messages set inbox_state = 'open', snoozed_until = null where inbox_state = 'snoozed' and snoozed_until <= now()`);
}

/** Link for a contact to connect Telegram (t.me/<bot>?start=<token>). */
export async function telegramConnectLink(ctx: ModuleContext, contactId: string) {
  uuid(contactId, "contactId");
  ctx.requirePermission(P.send);
  return ctx.db.tx(async (sql) => {
    const [c] = await sql<Row>`select owner_id from one_crm.contacts where id = ${contactId} and deleted_at is null`;
    if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
    const token = newToken(); // 128 random bits, single use; a new link replaces the old one
    const url = await ctx.integrations.telegram.startLink(token);
    if (!url) throw badRequest("Add a Telegram bot in Settings first.");
    await sql`update one_crm.contacts set telegram_link_token = ${token} where id = ${contactId}`;
    return { url };
  });
}
