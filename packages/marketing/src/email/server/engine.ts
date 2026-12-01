/**
 * Delivery engine: rendering with tracking links, the per-message send path, broadcast fan-out chunks and the
 * 5-minute tick (scheduled broadcasts + due sequence steps). Every send goes through canSend (domain/consent)
 * with the shared staging allow-list, and through ctx.integrations.email only.
 */
import { ModuleInactiveError, type ModuleContext, type Sql } from "@one/contract";
import { canSend, partitionRecipients, type SendDecision as SendDecisionT, type SuppressReason } from "../../domain/consent.ts";
import { emailExampleTextErrors, validateEmailBlocks, type EmailBlock } from "../../domain/blocks.ts";
import { renderEmail, trackableLinks, unsubscribeHeaders } from "../../domain/render.ts";
import { applyAction, enroll, planTick, type Enrollment, type Sequence } from "../../domain/sequences.ts";
import { sendAllowlist } from "../../shared/data.ts";
import { badRequest } from "../../shared/http.ts";
import { CLICK_SEGMENTS, crmSendBlock, onSitesHost, publicApiFromPageHref, sendRefusal, splitAudience, trackTextLinks, type SendRefusal } from "../lib/util.ts";
import {
  YEAR_SECONDS, allContacts, saveEnrollment, segmentById, sendAudience, sendById, sendCounts, sequenceById, snapshot, stepsOf,
  templateById, toDomainEnrollment, toDomainSequence, type ContactDb, type EnrollmentDb, type SequenceDb, type TemplateDb,
} from "./db.ts";
import type { SendDb } from "./db.ts";
import { queueAgentMessage, type EnrollHow } from "./agent.ts";

export const CHUNK_SIZE = 100;
const TICK_ENROLLMENT_BATCH = 50;
const RUN_BUDGET_MS = 15_000;

/* ───────── footer (legal sender identity) ───────── */

export interface Footer { businessName: string; postalAddress: string | null; fromName: string; replyTo: string | null; source: "business" | "email_settings" | null }

/** Business name + postal address for the email footer. The business profile wins; the Email screen fallback fills gaps. */
export async function footerInfo(ctx: ModuleContext): Promise<Footer> {
  const [b, fallback] = await Promise.all([ctx.business(), ctx.settings.get<string>("footer_postal_address")]); // W3 speed: side by side
  const fromProfile = b.postalAddress?.trim() || null;
  const fromEmail = typeof fallback === "string" && fallback.trim() ? fallback.trim() : null;
  return {
    businessName: (b.legalName?.trim() || b.name).trim(),
    postalAddress: fromProfile ?? fromEmail,
    fromName: b.defaultFromName?.trim() || b.name,
    replyTo: b.replyTo,
    source: fromProfile ? "business" : fromEmail ? "email_settings" : null,
  };
}

export function requireAddress(f: Footer): string {
  if (!f.postalAddress) throw badRequest("Add your business address first. It is shown at the bottom of every email.");
  return f.postalAddress;
}

/* ───────── links ───────── */

export const apiHref = (ctx: ModuleContext, ...seg: string[]) => publicApiFromPageHref(ctx.publicHref(...seg), ctx.workspace.slug);
/** Tracked-click link: on the hosted-sites host when one is set, never a redirector on the app origin. */
export const clickHref = (ctx: ModuleContext, token: string) => onSitesHost(apiHref(ctx, ...CLICK_SEGMENTS, token), process.env.ONE_SITES_HOST);

export function unsubscribeLinks(ctx: ModuleContext, payload: Record<string, string | number | boolean>) {
  const token = ctx.tokens.sign(payload, { scope: "unsub", expiresInSeconds: YEAR_SECONDS });
  return { page: ctx.publicHref("u", token), oneClick: apiHref(ctx, "u", token) };
}

/** Blocks that are valid on their own (preview tolerates half-edited blocks; sending does not). */
export function validBlocks(blocks: unknown): EmailBlock[] {
  return (Array.isArray(blocks) ? blocks : []).filter((b) => validateEmailBlocks([b]).length === 0) as EmailBlock[];
}

/** Server-rendered preview with the real footer (placeholder address when it is missing). */
export async function renderPreview(ctx: ModuleContext, input: { subject: string; preheader?: string | null; blocks: unknown }) {
  const f = await footerInfo(ctx);
  const { html } = renderEmail({
    subject: input.subject || "(no subject)",
    preheader: input.preheader,
    blocks: validBlocks(input.blocks),
    sender: { businessName: f.businessName, postalAddress: f.postalAddress ?? "[Your business address]" },
    unsubscribeUrl: ctx.publicHref("u", "preview"),
  });
  return { html, addressMissing: !f.postalAddress, errors: validateEmailBlocks(input.blocks) };
}

/**
 * Problems that block sending a template (empty subject, invalid blocks, sample text left in). Test sends pass
 * { test: true }: a teammate may preview an unfinished draft, real recipients never get sample text.
 */
export function templateProblems(t: TemplateDb, subjectOverride?: string | null, opts: { test?: boolean } = {}): string[] {
  const errors = validateEmailBlocks(t.blocks);
  if (!opts.test) errors.push(...emailExampleTextErrors(t.blocks));
  if (!(subjectOverride ?? t.subject).trim()) errors.unshift("Add a subject line.");
  return errors;
}

/* ───────── one message ───────── */

interface MessageRow { id: string; to_email: string | null; subject: string; links: string[]; status: string; contact_id?: string | null }

/**
 * Ask CRM right before one email goes out (W2 B2: CRM is the record of truth for people it holds; never rely on
 * CRM -> Marketing events having arrived). Linked contacts by CRM id, others by address. null = send as decided
 * locally (CRM off, or an unlinked address CRM does not hold). Fails closed ("crm_unchecked", visible in the report):
 * a linked contact CRM does not return (the job's agent cannot see it; CRM deletes erase the mirror, so it is not
 * "gone"), or any CRM error (one skipped email beats a stalled queue or an unchecked send).
 */
export async function crmBlockFor(ctx: ModuleContext, contactId: string | null | undefined): Promise<SuppressReason | null> {
  if (!contactId) return null;
  const c = await ctx.db.tx(async (sql) => {
    const [r] = await sql<{ email: string | null; crm_contact_id: string | null; consent_source: string | null; archived: boolean }>`
      select email, crm_contact_id, consent_source, archived_at is not null archived from one_marketing.contacts where id = ${contactId}`;
    return r ?? null;
  });
  if (!c) return null;
  // Archived in CRM after this email was queued (M3): held here, CRM on or off.
  if (c.archived) return "archived";
  if (!ctx.modules.isActive("crm")) return null;
  try {
    type CrmView = Parameters<typeof crmSendBlock>[1];
    if (c.crm_contact_id) {
      const crm = (await ctx.modules.call("crm.getContact", { id: c.crm_contact_id })) as CrmView;
      return crm ? crmSendBlock(c, crm) : "crm_unchecked";
    }
    return c.email ? crmSendBlock(c, (await ctx.modules.call("crm.getContact", { email: c.email })) as CrmView) : null;
  } catch (e) {
    if (e instanceof ModuleInactiveError) return null;
    console.error("marketing: CRM permission check failed", e);
    return "crm_unchecked";
  }
}

/**
 * Render and hand one message to the provider, then record the outcome. The message row exists (and is
 * committed) before this runs; the provider idempotency key makes a retried job send it at most once.
 * One recipient per send() call (core counts recipients anyway). A core refusal (unverified owner, daily or hourly
 * cap) is returned so the caller stops and waits instead of trying the next recipient.
 */
export async function deliver(
  ctx: ModuleContext,
  msg: MessageRow,
  tpl: TemplateDb,
  footer: Footer,
  opts: { idempotencyKey: string; tags: Record<string, string> },
): Promise<{ status: "sent" | "failed"; refusal: SendRefusal | null }> {
  if (!msg.to_email) return { status: "failed", refusal: null };
  const address = requireAddress(footer);
  const links = msg.links ?? [];
  const sign = (p: Record<string, string | number>, scope: string) => ctx.tokens.sign(p, { scope, expiresInSeconds: YEAR_SECONDS });
  const track = (href: string) => {
    const l = links.indexOf(href);
    return l < 0 ? href : clickHref(ctx, sign({ m: msg.id, l }, "click"));
  };
  const unsub = unsubscribeLinks(ctx, { m: msg.id });
  const r = renderEmail({
    subject: msg.subject,
    preheader: tpl.preheader,
    blocks: tpl.blocks,
    sender: { businessName: footer.businessName, postalAddress: address },
    unsubscribeUrl: unsub.page,
    trackLink: track,
    openPixelUrl: apiHref(ctx, "o", sign({ m: msg.id }, "open")),
  });
  const res = await ctx.integrations.email.send({
    to: [msg.to_email],
    subject: msg.subject,
    text: trackTextLinks(r.text, links, track),
    html: r.html,
    fromName: tpl.from_name || footer.fromName,
    ...(footer.replyTo ? { replyTo: footer.replyTo } : {}),
    headers: unsubscribeHeaders(unsub.oneClick),
    idempotencyKey: opts.idempotencyKey,
    tags: opts.tags,
  });
  const failed = res.status === "failed";
  const reason = failed ? (res.error ?? "Could not send").slice(0, 300) : res.status === "suppressed" && !res.error ? "Recorded only (test environment)" : null;
  await ctx.db.tx((sql) => sql`
    update one_marketing.messages set status = ${failed ? "failed" : "sent"}, status_reason = ${reason},
      provider_message_id = coalesce(${res.messageId ?? res.id ?? null}, provider_message_id), sent_at = case when ${failed} then sent_at else now() end
    where id = ${msg.id}`);
  return { status: failed ? "failed" : "sent", refusal: failed ? sendRefusal(res.error) : null };
}

/**
 * Workspace-wide pause after a core refusal: every later broadcast chunk, sequence tick or new sign-up's tick
 * waits for the reset without calling core again (ticks run side by side; each would otherwise spend one refused call).
 */
const PAUSE_KEY = "email_paused";
async function activePause(ctx: ModuleContext): Promise<SendRefusal | null> {
  const v = await ctx.settings.get<{ kind: SendRefusal["kind"]; retryAt: string; text: string }>(PAUSE_KEY);
  const at = v ? Date.parse(v.retryAt) : NaN;
  return v && Number.isFinite(at) && at > Date.now() ? { kind: v.kind, retryAt: new Date(at), text: v.text } : null;
}
async function rememberPause(ctx: ModuleContext, r: SendRefusal) {
  await ctx.settings.set(PAUSE_KEY, { kind: r.kind, retryAt: r.retryAt.toISOString(), text: r.text });
}

/**
 * Tell people once per window why email stopped. ctx.rateLimit is per workspace; the first call in the window
 * passes, so a paused broadcast or a deferred sequence batch does not send a notice every attempt.
 */
async function noticeRefusal(ctx: ModuleContext, refusal: SendRefusal, scope: string, to: string[], title: string, link: string) {
  if (!to.length) return;
  if (!(await ctx.rateLimit(`refused:${refusal.kind}:${scope}`, 1, 6 * 3600))) return;
  await ctx.notify({ to, kind: "marketing.email_paused", groupKey: `email-paused:${scope}`, title, body: refusal.text, link });
}

/** "Send test to me": renders like a real send; links are not tracked; still gated by canSend + allow-list. */
export async function sendTest(ctx: ModuleContext, input: { templateId: string; subject?: string | null; sendId?: string | null }) {
  const to = ctx.principal.email;
  if (!to) throw badRequest("Test emails go to your own address; this account has none.");
  const tpl = await ctx.db.tx((sql) => templateById(sql, input.templateId));
  const problems = templateProblems(tpl, input.subject, { test: true });
  if (problems.length) throw badRequest(problems[0]!, problems);
  const footer = await footerInfo(ctx);
  const address = requireAddress(footer);
  const d = canSend({ email: to, consent: "subscribed" }, { allowlist: await sendAllowlist(ctx), isTestSend: true });
  if (!d.ok) throw badRequest("Test emails can only go to the test recipients set for this environment.");
  if (!(await ctx.rateLimit(`test:${ctx.principal.id}`, 20, 3600))) throw badRequest("You've sent a lot of tests. Try again in a while.");
  const unsub = unsubscribeLinks(ctx, { test: 1 });
  const subject = `[Test] ${(input.subject || tpl.subject).trim()}`;
  const r = renderEmail({ subject, preheader: tpl.preheader, blocks: tpl.blocks, sender: { businessName: footer.businessName, postalAddress: address }, unsubscribeUrl: unsub.page });
  const res = await ctx.integrations.email.send({
    to: [d.email], subject, text: r.text, html: r.html, fromName: tpl.from_name || footer.fromName,
    ...(footer.replyTo ? { replyTo: footer.replyTo } : {}), headers: unsubscribeHeaders(unsub.oneClick),
    tags: { kind: "test", ...(input.sendId ? { send: input.sendId } : {}) },
  });
  if (res.status === "failed") throw badRequest(res.error ?? "The test email could not be sent.");
  await ctx.db.tx(async () => {
    await ctx.audit.log({ action: "marketing.email.test_sent", targetType: "template", targetId: tpl.id, data: { to: d.email, sendId: input.sendId ?? null } });
  });
  return { ok: true, to: d.email };
}

/* ───────── broadcasts ───────── */

/**
 * The email still has sample text (or another blocking problem) at send time. Before anyone got it: back to draft.
 * Part-way through: stopped (people already sent to keep their copy). The creator is told why either way.
 */
async function holdUnfinishedSend(sql: Sql, ctx: ModuleContext, send: SendDb, problems: string[], beforeFirst: boolean) {
  if (beforeFirst) {
    await sql`update one_marketing.email_sends set status = 'draft', scheduled_at = null, started_at = null, updated_at = now() where id = ${send.id} and status = 'sending'`;
  } else {
    await sql`update one_marketing.email_sends set status = 'cancelled', finished_at = now(), updated_at = now() where id = ${send.id} and status = 'sending'`;
  }
  await ctx.audit.log({ action: "marketing.send.held_unfinished", targetType: "send", targetId: send.id, data: { problems: problems.slice(0, 5), beforeFirst } });
  await ctx.realtime.publish(`marketing:send:${send.id}`, { id: send.id, status: beforeFirst ? "draft" : "cancelled" });
  if (send.created_by) {
    await ctx.notify({
      to: [send.created_by], kind: "marketing.send_held", groupKey: `send:${send.id}`,
      title: beforeFirst ? `"${send.name}" was not sent` : `"${send.name}" was stopped part-way`,
      body: `${problems[0]} ${beforeFirst ? "It is back in drafts." : "Nobody else will get it."}`,
      link: ctx.href("email", "broadcasts", send.id),
    });
  }
}

/** Job "marketing.send.chunk": fan out ~CHUNK_SIZE recipients of a broadcast, then enqueue the next chunk. */
export async function runSendChunk(ctx: ModuleContext, payload: { sendId: string; offset: number; after?: string }): Promise<void> {
  const started = Date.now();
  // Keyset paging by contact id: people leaving the segment mid-send cannot shift anyone out of a later chunk.
  const after = typeof payload.after === "string" ? payload.after : "";
  const allowlist = await sendAllowlist(ctx);
  const prep = await ctx.db.tx(async (sql) => {
    const send = await sendById(sql, payload.sendId);
    if (send.status !== "sending" || !send.template_id || !send.segment_id) return null;
    const tpl = await templateById(sql, send.template_id);
    // Checked again here: a scheduled send (or the email it uses) may have been edited since it was started.
    const problems = templateProblems(tpl, send.subject_override);
    if (problems.length) {
      await holdUnfinishedSend(sql, ctx, send, problems, after === "");
      return null;
    }
    const seg = await segmentById(sql, send.segment_id);
    const members = (await sendAudience(sql, seg)).filter((m) => m.id > after).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, CHUNK_SIZE);
    const subject = (send.subject_override || tpl.subject).trim();
    const links = trackableLinks(tpl.blocks);
    const { send: ok, suppressed } = splitAudience(partitionRecipients(members, { allowlist }));
    // Rows first (unique (send_id, contact_id)): a retried chunk never creates a second message per person.
    for (const s of ok) {
      await sql`insert into one_marketing.messages (workspace_id, contact_id, send_id, campaign_id, to_email, subject, links, status)
        values (${ctx.workspace.id}, ${s.recipient.id}, ${send.id}, ${send.campaign_id}, ${s.email}, ${subject}, ${links}, 'queued')
        on conflict do nothing`;
    }
    for (const s of suppressed) {
      await sql`insert into one_marketing.messages (workspace_id, contact_id, send_id, campaign_id, to_email, subject, status, status_reason)
        values (${ctx.workspace.id}, ${s.recipient.id}, ${send.id}, ${send.campaign_id}, ${s.recipient.email}, ${subject}, 'suppressed', ${s.reason})
        on conflict do nothing`;
    }
    const ids = members.map((m) => m.id);
    const queued = ids.length
      ? await sql<MessageRow>`select id, to_email, subject, links, status, contact_id from one_marketing.messages
          where send_id = ${send.id} and contact_id = any(${ids}::uuid[]) and status = 'queued' order by contact_id`
      : [];
    return { send, tpl, queued, full: members.length === CHUNK_SIZE, lastId: members.at(-1)?.id ?? after };
  });
  if (!prep) return;
  const footer = await footerInfo(ctx);
  let rest = false;
  let refused: SendRefusal | null = await activePause(ctx);
  for (const m of prep.queued) {
    if (refused) break;
    if (Date.now() - started > RUN_BUDGET_MS) { rest = true; break; }
    // "Stop sending" marks the rest suppressed while this chunk runs: re-check right before each email goes out
    // (W2 checker 3 follow-up: people still got it after Stop). At most the one email already in flight is sent.
    const [live] = await ctx.db.tx((sql) => sql<{ ok: boolean }[]>`select true as ok from one_marketing.messages m
      join one_marketing.email_sends s on s.id = m.send_id where m.id = ${m.id} and m.status = 'queued' and s.status = 'sending'`);
    if (!live) continue;
    const blocked = await crmBlockFor(ctx, m.contact_id);
    if (blocked) {
      await ctx.db.tx((sql) => sql`update one_marketing.messages set status = 'suppressed', status_reason = ${blocked} where id = ${m.id} and status = 'queued'`);
      continue;
    }
    const d = await deliver(ctx, m, prep.tpl, footer, {
      idempotencyKey: `msg:${m.id}`,
      tags: { send: prep.send.id, ...(prep.send.campaign_id ? { campaign: prep.send.campaign_id } : {}) },
    });
    if (d.refusal) {
      // Core refused: everyone after this person would be refused too. Put them back in the queue and pause
      // the broadcast until the window resets; "Stop sending" still works while it waits.
      // Only while the broadcast is still sending: a Stop that landed during the call keeps this person out.
      await ctx.db.tx((sql) => sql`update one_marketing.messages m set status = 'queued', status_reason = null from one_marketing.email_sends s
        where m.id = ${m.id} and m.status = 'failed' and s.id = m.send_id and s.status = 'sending'`);
      refused = d.refusal;
      await rememberPause(ctx, d.refusal);
      break;
    }
  }
  if (refused) {
    const r = refused;
    await ctx.db.tx(async (sql) => {
      const send = await sendById(sql, prep.send.id, true);
      if (send.status !== "sending") return;
      const counts = await sendCounts(sql, send.id);
      await sql`update one_marketing.email_sends set counts = ${sql.json(counts)}, updated_at = now() where id = ${send.id}`;
      await ctx.audit.log({ action: "marketing.send.paused_by_limit", targetType: "send", targetId: send.id, data: { kind: r.kind, retryAt: r.retryAt.toISOString() } });
      await ctx.realtime.publish(`marketing:send:${send.id}`, { id: send.id, status: "sending", counts });
      await ctx.jobs.enqueue("marketing.send.chunk", { sendId: send.id, offset: 0, after }, { key: `${send.id}:${after || "start"}:wait:${r.retryAt.getTime()}`, runAt: r.retryAt });
    });
    if (prep.send.created_by) {
      await noticeRefusal(ctx, r, `send:${prep.send.id}`, [prep.send.created_by], `"${prep.send.name}" is paused`, ctx.href("email", "broadcasts", prep.send.id));
    }
    return;
  }
  await ctx.db.tx(async (sql) => {
    const send = await sendById(sql, prep.send.id, true);
    const counts = await sendCounts(sql, send.id);
    if (send.status !== "sending") {
      await sql`update one_marketing.email_sends set counts = ${sql.json(counts)}, updated_at = now() where id = ${send.id}`;
      await ctx.realtime.publish(`marketing:send:${send.id}`, { id: send.id, status: send.status, counts });
      return;
    }
    if (rest || prep.full) {
      const next = rest ? after : prep.lastId;
      await sql`update one_marketing.email_sends set counts = ${sql.json(counts)}, updated_at = now() where id = ${send.id}`;
      await ctx.realtime.publish(`marketing:send:${send.id}`, { id: send.id, status: "sending", counts });
      await ctx.jobs.enqueue("marketing.send.chunk", { sendId: send.id, offset: 0, after: next }, { key: `${send.id}:${next || "start"}${rest ? `:${Date.now()}` : ""}` });
      return;
    }
    await sql`update one_marketing.email_sends set status = 'sent', finished_at = now(), counts = ${sql.json(counts)}, updated_at = now() where id = ${send.id}`;
    await ctx.audit.log({ action: "marketing.send.finished", targetType: "send", targetId: send.id, data: counts });
    await ctx.realtime.publish(`marketing:send:${send.id}`, { id: send.id, status: "sent" });
    if (send.created_by) {
      await ctx.notify({
        to: [send.created_by], kind: "marketing.send_finished", groupKey: `send:${send.id}`,
        title: `"${send.name}" has finished sending`,
        body: `${counts.sent ?? 0} sent, ${counts.suppressed ?? 0} skipped${counts.failed ? `, ${counts.failed} failed` : ""}.`,
        link: ctx.href("email", "broadcasts", send.id),
      });
    }
  });
}

/* ───────── sequences ───────── */

/** Enroll a contact in a sequence (no-op when inactive or already enrolled). Call inside a tx. */
export async function enrollContact(sql: Sql, ctx: ModuleContext, seqRow: SequenceDb, contactId: string, how: EnrollHow = "manual"): Promise<Enrollment | null> {
  const steps = await stepsOf(sql, [seqRow.id]);
  const seq = toDomainSequence(seqRow, steps);
  // Signed up again after CRM "No permission": staff's No stays in force, so no sequence is started by any path
  // (form, list, manual, deal, review list); each step would only be skipped and used up (adjudication 2026-11-28).
  const [held] = await sql<{ h: boolean }>`select (signed_up_after_no_at is not null and consent = 'subscribed') or archived_at is not null h from one_marketing.contacts where id = ${contactId}`;
  if (held?.h) return null;
  const [existing] = await sql<EnrollmentDb>`select * from one_marketing.enrollments where sequence_id = ${seq.id} and contact_id = ${contactId}`;
  const e = enroll(seq, contactId, existing ? toDomainEnrollment(existing) : null, new Date(), crypto.randomUUID());
  if (!e) return null;
  const rows = await sql`insert into one_marketing.enrollments (id, workspace_id, sequence_id, contact_id, next_run_at, status)
    values (${e.id}, ${ctx.workspace.id}, ${seq.id}, ${contactId}, ${e.nextRunAt}, 'active') on conflict (sequence_id, contact_id) do nothing returning id`;
  if (!rows.length) return null;
  await ctx.audit.log({ action: "marketing.sequence.enrolled", targetType: "sequence", targetId: seq.id, data: { contactId, enrollmentId: e.id } });
  // "Message an agent" (contract 1.2.1): queued in this tx, sent by a job after commit.
  await queueAgentMessage(sql, ctx, seqRow, e.id, contactId, how);
  // Run the first step on time even when the cron slot is minutes away.
  await ctx.jobs.enqueue("marketing.email.tick", {}, { key: `enr:${e.id}`, runAt: e.nextRunAt ? new Date(e.nextRunAt) : undefined });
  return e;
}

/** Active sequences whose trigger matches, for one contact (form submit / segment join). Call inside a tx. */
export async function enrollByTrigger(
  sql: Sql, ctx: ModuleContext, contactId: string,
  match: (s: SequenceDb) => boolean,
): Promise<number> {
  const seqs = await sql<SequenceDb>`select id, name, campaign_id, trigger, exit_on, status, created_at, updated_at from one_marketing.sequences where status = 'active'`;
  let n = 0;
  for (const s of seqs) if (match(s) && (await enrollContact(sql, ctx, s, contactId, "trigger"))) n++;
  return n;
}

async function runSequenceSteps(ctx: ModuleContext, started: number): Promise<boolean> {
  const allowlist = await sendAllowlist(ctx);
  const plan = await ctx.db.tx(async (sql) => {
    const due = await sql<EnrollmentDb>`select e.* from one_marketing.enrollments e join one_marketing.sequences s on s.id = e.sequence_id
      where e.status = 'active' and s.status = 'active' and e.next_run_at <= now() order by e.next_run_at limit ${TICK_ENROLLMENT_BATCH}`;
    if (!due.length) return null;
    const seqRows = await sql<SequenceDb>`select id, name, campaign_id, trigger, exit_on, status, created_at, updated_at from one_marketing.sequences
      where id = any(${[...new Set(due.map((d) => d.sequence_id))]}::uuid[])`;
    const steps = await stepsOf(sql, seqRows.map((s) => s.id));
    const seqs: Sequence[] = seqRows.map((s) => toDomainSequence(s, steps));
    const enrollments = due.map(toDomainEnrollment);
    const contactRows = await sql<ContactDb>`select * from one_marketing.contacts where id = any(${due.map((d) => d.contact_id)}::uuid[])`;
    return { seqRows, enrollments, actions: planTick(seqs, enrollments, new Date()), contacts: new Map(contactRows.map((c) => [c.id, snapshot(c)])), full: due.length === TICK_ENROLLMENT_BATCH };
  });
  if (!plan) return false;
  const footer = await footerInfo(ctx);
  const templates = new Map<string, TemplateDb>();
  const byEnrollment = new Map(plan.enrollments.map((e) => [e.id, e]));
  let refused: SendRefusal | null = await activePause(ctx);
  const waiting: string[] = [];
  for (const a of plan.actions) {
    if (Date.now() - started > RUN_BUDGET_MS) return true;
    const current = byEnrollment.get(a.enrollmentId);
    if (!current) continue;
    if (a.kind === "send") {
      // Core refused an email this tick: later ones would be refused too; they wait for the window instead.
      if (refused) { waiting.push(a.enrollmentId); byEnrollment.delete(a.enrollmentId); continue; }
      const seq = plan.seqRows.find((s) => s.id === current.sequenceId)!;
      const contact = plan.contacts.get(a.contactId);
      const local0 = contact ? canSend(contact, { allowlist }) : ({ ok: false, reason: "invalid_email" } as const);
      // Signed up again after CRM "No permission": staff's No holds here too, also when CRM is off (consent adjudication 2026-11-28).
      const local: SendDecisionT = local0.ok && contact?.signedUpAfterNoAt ? { ok: false, reason: "crm_no_permission" } : local0;
      const crmBlock = local.ok ? await crmBlockFor(ctx, a.contactId) : null;
      const decision: SendDecisionT = crmBlock ? { ok: false, reason: crmBlock } : local;
      const msg = await ctx.db.tx(async (sql) => {
        let tpl = templates.get(a.templateId);
        if (!tpl) { tpl = await templateById(sql, a.templateId); templates.set(tpl.id, tpl); }
        // The email of a live sequence may have been edited back to sample text: turn the sequence off instead of sending.
        const problems = templateProblems(tpl);
        if (problems.length) {
          const paused = await sql`update one_marketing.sequences set status = 'paused', updated_at = now() where id = ${seq.id} and status = 'active' returning id`;
          if (paused.length) {
            await ctx.audit.log({ action: "marketing.sequence.paused_unfinished", targetType: "sequence", targetId: seq.id, data: { templateId: tpl.id, problems: problems.slice(0, 5) } });
            const admins = (await ctx.members()).filter((mm) => mm.principal.kind !== "agent" && (mm.roleId === "owner" || mm.roleId === "admin")).map((mm) => mm.principal.id);
            if (admins.length) await ctx.notify({ to: admins, kind: "marketing.sequence_paused", groupKey: `seq:${seq.id}`,
              title: `"${seq.name}" was turned off`, body: `One of its emails is not ready to send. ${problems[0]}`, link: ctx.href("email", "sequences", seq.id) });
          }
          return null;
        }
        const status = decision.ok ? "queued" : "suppressed";
        const reason: SuppressReason | null = decision.ok ? null : decision.reason;
        await sql`insert into one_marketing.messages (workspace_id, contact_id, enrollment_id, step_id, campaign_id, to_email, subject, links, status, status_reason)
          values (${ctx.workspace.id}, ${a.contactId}, ${a.enrollmentId}, ${a.stepId}, ${seq.campaign_id}, ${decision.ok ? decision.email : contact?.email ?? null},
            ${tpl.subject.trim() || seq.name}, ${trackableLinks(tpl.blocks)}, ${status}, ${reason})
          on conflict (enrollment_id, step_id) where enrollment_id is not null do nothing`;
        const [m] = await sql<MessageRow>`select id, to_email, subject, links, status from one_marketing.messages where enrollment_id = ${a.enrollmentId} and step_id = ${a.stepId}`;
        return { m: m!, tpl };
      });
      if (!msg) { byEnrollment.delete(a.enrollmentId); continue; }
      if ((msg.m.status === "failed" || msg.m.status === "queued") && !decision.ok) {
        // Consent changed since the row was written (failed attempt, or queued before a crash): do not send; record why.
        await ctx.db.tx((sql) => sql`update one_marketing.messages set status = 'suppressed', status_reason = ${decision.reason} where id = ${msg.m.id} and status in ('failed', 'queued')`);
      } else if (msg.m.status === "queued" || msg.m.status === "failed") {
        const r = await deliver(ctx, msg.m, msg.tpl, footer, {
          idempotencyKey: a.idempotencyKey,
          tags: { sequence: current.sequenceId, ...(seq.campaign_id ? { campaign: seq.campaign_id } : {}) },
        });
        if (r.refusal) { refused = r.refusal; waiting.push(a.enrollmentId); await rememberPause(ctx, r.refusal); }
        if (r.status === "failed") byEnrollment.delete(a.enrollmentId); // retry this step later; do not advance
      }
      continue;
    }
    const next = applyAction(current, a);
    byEnrollment.set(a.enrollmentId, next);
    await ctx.db.tx((sql) => saveEnrollment(sql, next));
  }
  if (refused && waiting.length) {
    const r = refused;
    await ctx.db.tx(async (sql) => {
      await sql`update one_marketing.enrollments set next_run_at = greatest(next_run_at, ${r.retryAt}) where id = any(${waiting}::uuid[]) and status = 'active'`;
      await ctx.audit.log({ action: "marketing.sequence.paused_by_limit", targetType: "workspace", targetId: ctx.workspace.id, data: { kind: r.kind, retryAt: r.retryAt.toISOString(), waiting: waiting.length } });
    });
    const admins = (await ctx.members()).filter((mm) => mm.principal.kind !== "agent" && (mm.roleId === "owner" || mm.roleId === "admin")).map((mm) => mm.principal.id);
    await noticeRefusal(ctx, r, "sequences", admins, "Sequence emails are paused", ctx.href("email", "sequences"));
  }
  return plan.full;
}

/** Job "marketing.email.tick": start due scheduled broadcasts, then send due sequence steps (bounded). */
export async function runTick(ctx: ModuleContext): Promise<void> {
  const started = Date.now();
  await ctx.db.tx(async (sql) => {
    const due = await sql<{ id: string }>`update one_marketing.email_sends set status = 'sending', started_at = now(), updated_at = now()
      where status = 'scheduled' and scheduled_at <= now() returning id`;
    for (const d of due) {
      await ctx.jobs.enqueue("marketing.send.chunk", { sendId: d.id, offset: 0 }, { key: `${d.id}:0` });
      await ctx.audit.log({ action: "marketing.send.started", targetType: "send", targetId: d.id, data: { scheduled: true } });
      await ctx.realtime.publish(`marketing:send:${d.id}`, { id: d.id, status: "sending" });
    }
  });
  const more = await runSequenceSteps(ctx, started);
  if (more) await ctx.jobs.enqueue("marketing.email.tick", {}, { key: "more" });
}

/** All contacts, loaded once (rule previews, counts). */
export const loadContacts = allContacts;
export { sequenceById };
