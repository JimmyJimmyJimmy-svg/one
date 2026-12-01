/**
 * Email content services: templates, broadcasts (email_sends) and sequences. Shared by the API, pages and agent tools.
 * Every mutation: permission -> one ctx.db.tx { write -> audit -> search -> jobs/events }.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { EMAIL_BLOCK_TYPES, MAX_BLOCKS, defaultEmailBlock, starterEmailBlocks, validateEmailBlocks, type EmailBlock } from "../../domain/blocks.ts";
import { partitionRecipients } from "../../domain/consent.ts";
import { MAX_DELAY_MINUTES, MAX_STEPS, transitionSequence, validateSequence, triggerMatches, type Trigger } from "../../domain/sequences.ts";
import { normalizeEmail } from "../../domain/text.ts";
import { sendAllowlist } from "../../shared/data.ts";
import { PERM } from "../../shared/types.ts";
import { HttpError, badRequest, isUuid, notFound } from "../../shared/http.ts";
import { cleanText, splitAudience } from "../lib/util.ts";
import {
  campaignOptions, formOptions, iso, segmentById, sendAudience, sendById, sendCounts, sendJson, sequenceById, stepsOf,
  templateById, templateJson, toDomainSequence, type SendDb, type SequenceDb, type StepDb, type TemplateDb,
} from "./db.ts";
import { agentLogSelect, type AgentLogRow } from "./agent.ts";
import { crmBlockFor, enrollContact, footerInfo, renderPreview, requireAddress, sendTest, templateProblems } from "./engine.ts";

/* ───────── address (footer) ───────── */

export async function getEmailSettings(ctx: ModuleContext) {
  const [f, fallback] = await Promise.all([footerInfo(ctx), ctx.settings.get<string>("footer_postal_address")]);
  return { businessName: f.businessName, postalAddress: f.postalAddress, addressSource: f.source, fallbackAddress: typeof fallback === "string" ? fallback : "", fromName: f.fromName };
}

export async function updateEmailSettings(ctx: ModuleContext, input: { postalAddress?: unknown }) {
  ctx.requirePermission(PERM.send);
  const addr = input.postalAddress === null ? "" : cleanText(input.postalAddress, 300);
  if (input.postalAddress !== null && input.postalAddress !== "" && !addr) throw badRequest("Enter your business address.");
  await ctx.settings.set("footer_postal_address", addr ?? "");
  await ctx.db.tx(async () => {
    await ctx.audit.log({ action: "marketing.email.settings_updated", data: { postalAddress: !!addr } });
  });
  return getEmailSettings(ctx);
}

/* ───────── templates ───────── */


function cleanBlocks(v: unknown): EmailBlock[] {
  if (!Array.isArray(v)) throw badRequest("Blocks must be a list.");
  if (v.length > MAX_BLOCKS) throw badRequest(`An email can have at most ${MAX_BLOCKS} blocks.`);
  // Keep only known types and known props; content is checked fully before sending.
  return v.map((raw) => {
    const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const type = EMAIL_BLOCK_TYPES.includes(b.type as EmailBlock["type"]) ? (b.type as EmailBlock["type"]) : null;
    if (!type) throw badRequest("Unknown block type.");
    const s = (k: string, max = 5000) => (typeof b[k] === "string" ? (b[k] as string).slice(0, max) : "");
    switch (type) {
      case "heading": return { type, text: s("text", 200) };
      case "text": return { type, body: s("body") };
      case "button": return { type, label: s("label", 40), href: s("href", 2000) };
      case "image": return s("href", 2000) ? { type, url: s("url", 2000), alt: s("alt", 200), href: s("href", 2000) } : { type, url: s("url", 2000), alt: s("alt", 200) };
      case "divider": return { type };
    }
  });
}

export const starterBlocks = starterEmailBlocks;

export async function listTemplates(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<TemplateDb>`select id, name, subject, preheader, blocks, from_name, created_at, updated_at from one_marketing.email_templates order by updated_at desc limit 500`;
    return rows.map(templateJson);
  });
}

export async function getTemplate(ctx: ModuleContext, id: string) {
  const t = await ctx.db.tx(async (sql) => {
    const tpl = await templateById(sql, id);
    const [u] = await sql<{ sends: number; steps: number }>`select
      (select count(*)::int from one_marketing.email_sends where template_id = ${id}) sends,
      (select count(*)::int from one_marketing.sequence_steps where template_id = ${id}) steps`;
    return { tpl, usedBy: { broadcasts: u?.sends ?? 0, sequenceSteps: u?.steps ?? 0 } };
  });
  return { template: templateJson(t.tpl), usedBy: t.usedBy, problems: templateProblems(t.tpl) };
}

export async function createTemplate(ctx: ModuleContext, input: { name?: unknown; subject?: unknown; preheader?: unknown; blocks?: unknown; fromName?: unknown }) {
  ctx.requirePermission(PERM.email);
  const name = cleanText(input.name, 120) ?? "Untitled email";
  const blocks = input.blocks === undefined ? starterBlocks() : cleanBlocks(input.blocks);
  const subject = cleanText(input.subject, 200) ?? "";
  const preheader = cleanText(input.preheader, 200) ?? "";
  const fromName = cleanText(input.fromName, 80);
  return ctx.db.tx(async (sql) => {
    const [t] = await sql<TemplateDb>`insert into one_marketing.email_templates (workspace_id, name, subject, preheader, blocks, from_name)
      values (${ctx.workspace.id}, ${name}, ${subject}, ${preheader}, ${sql.json(blocks)}, ${fromName}) returning *`;
    await ctx.audit.log({ action: "marketing.template.created", targetType: "template", targetId: t!.id, data: { name } });
    await indexTemplate(ctx, t!);
    return { template: templateJson(t!) };
  });
}

export async function updateTemplate(ctx: ModuleContext, id: string, input: { name?: unknown; subject?: unknown; preheader?: unknown; blocks?: unknown; fromName?: unknown }) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    const cur = await templateById(sql, id);
    const name = input.name === undefined ? cur.name : cleanText(input.name, 120);
    if (!name) throw badRequest("Give this email a name.", { field: "name" });
    const subject = input.subject === undefined ? cur.subject : cleanText(input.subject, 200) ?? "";
    const preheader = input.preheader === undefined ? cur.preheader : cleanText(input.preheader, 200) ?? "";
    const fromName = input.fromName === undefined ? cur.from_name : cleanText(input.fromName, 80);
    const blocks = input.blocks === undefined ? cur.blocks : cleanBlocks(input.blocks);
    const [t] = await sql<TemplateDb>`update one_marketing.email_templates set name = ${name}, subject = ${subject}, preheader = ${preheader},
      from_name = ${fromName}, blocks = ${sql.json(blocks)}, updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.template.updated", targetType: "template", targetId: id });
    await indexTemplate(ctx, t!);
    return { template: templateJson(t!), problems: templateProblems(t!) };
  });
}

export async function duplicateTemplate(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  const t = await ctx.db.tx((sql) => templateById(sql, id));
  return createTemplate(ctx, { name: `${t.name} (copy)`.slice(0, 120), subject: t.subject, preheader: t.preheader, blocks: t.blocks, fromName: t.from_name });
}

export async function deleteTemplate(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    await templateById(sql, id);
    const [u] = await sql<{ n: number }>`select
      ((select count(*) from one_marketing.email_sends where template_id = ${id}) + (select count(*) from one_marketing.sequence_steps where template_id = ${id}))::int n`;
    if (u && u.n > 0) throw new HttpError(409, "This email is used by a broadcast or a sequence. Remove it there first.");
    await sql`delete from one_marketing.email_templates where id = ${id}`;
    await ctx.audit.log({ action: "marketing.template.deleted", targetType: "template", targetId: id });
    await ctx.search.remove("template", id);
    return { ok: true };
  });
}

async function indexTemplate(ctx: ModuleContext, t: TemplateDb) {
  const text = (Array.isArray(t.blocks) ? t.blocks : []).map((b) => (b.type === "heading" ? b.text : b.type === "text" ? b.body : b.type === "button" ? b.label : "")).join(" ");
  await ctx.search.index({
    type: "template", id: t.id, title: t.name, body: `${t.subject} ${text}`.slice(0, 4000),
    url: ctx.href("email", "templates", t.id), permission: PERM.view, updatedAt: iso(t.updated_at) ?? undefined,
  });
}

export async function previewTemplate(ctx: ModuleContext, input: { subject?: unknown; preheader?: unknown; blocks?: unknown }) {
  return renderPreview(ctx, {
    subject: typeof input.subject === "string" ? input.subject.slice(0, 200) : "",
    preheader: typeof input.preheader === "string" ? input.preheader.slice(0, 200) : "",
    blocks: Array.isArray(input.blocks) ? input.blocks.slice(0, MAX_BLOCKS) : [],
  });
}

export async function testTemplate(ctx: ModuleContext, id: string, input: { subject?: unknown }) {
  ctx.requirePermission(PERM.email);
  return sendTest(ctx, { templateId: id, subject: typeof input.subject === "string" ? input.subject : null });
}

export { defaultEmailBlock };

/* ───────── broadcasts ───────── */

export async function listBroadcasts(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<SendDb & { template_name: string | null; segment_name: string | null }>`
      select s.*, t.name template_name, g.name segment_name from one_marketing.email_sends s
      left join one_marketing.email_templates t on t.id = s.template_id left join one_marketing.segments g on g.id = s.segment_id
      order by coalesce(s.finished_at, s.scheduled_at, s.created_at) desc limit 500`;
    return rows.map((r) => ({ ...sendJson(r), templateName: r.template_name, segmentName: r.segment_name }));
  });
}

/**
 * Who would get it right now: the send audience (members + people left out for permission, J3b) split by the same
 * checks the fan-out uses, so "will send" and "skipped" match what the send records.
 */
async function audienceEstimate(sql: Sql, ctx: ModuleContext, segmentId: string | null, allowlist: string[] | null) {
  if (!segmentId) return null;
  const seg = await segmentById(sql, segmentId);
  const members = await sendAudience(sql, seg);
  const { send, suppressed } = splitAudience(partitionRecipients(members, { allowlist }));
  const reasons: Record<string, number> = {};
  for (const s of suppressed) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
  return { total: members.length, willSend: send.length, skipped: suppressed.length, reasons, sendIds: send.map((s) => s.recipient.id) };
}
type EstimateFull = NonNullable<Awaited<ReturnType<typeof audienceEstimate>>>;
const publicEstimate = ({ sendIds: _ids, ...e }: EstimateFull) => e;

/** Above this many people the confirmation counts from Marketing's own records (the send still asks CRM per email). */
export const FRESH_CRM_CHECK_MAX = 100;

/**
 * The count for the "Send now" confirmation, computed when it opens (W2 checker 6: a page-load count said 2 when 1
 * was left after a CRM change). Also asks CRM, as the send does right before each email, so a CRM "No permission"
 * saved a moment ago is counted as skipped even before it has reached Marketing.
 */
export async function freshEstimate(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  const allowlist = await sendAllowlist(ctx);
  const est = await ctx.db.tx(async (sql) => {
    const s = await sendById(sql, id);
    return s.status === "draft" || s.status === "scheduled" ? audienceEstimate(sql, ctx, s.segment_id, allowlist) : null;
  });
  if (!est) return { estimate: null };
  // null = CRM is off (nothing to check); false = not every person could be checked here.
  let crmChecked: boolean | null = ctx.modules.isActive("crm") ? false : null;
  if (crmChecked === false && est.sendIds.length <= FRESH_CRM_CHECK_MAX) {
    crmChecked = true;
    const blocks: Array<string | null> = [];
    for (let i = 0; i < est.sendIds.length; i += 10) {
      blocks.push(...(await Promise.all(est.sendIds.slice(i, i + 10).map((cid) => crmBlockFor(ctx, cid)))));
    }
    for (const b of blocks) {
      // "Couldn't check" here usually means this user can't see the CRM record; the send job asks with full access,
      // so it is not counted as skipped (that would undercount, checker r1). The send decides for them.
      if (!b) continue;
      if (b === "crm_unchecked") { crmChecked = false; continue; }
      est.willSend--; est.skipped++; est.reasons[b] = (est.reasons[b] ?? 0) + 1;
    }
  }
  return { estimate: { ...publicEstimate(est), crmChecked } };
}

export async function getBroadcast(ctx: ModuleContext, id: string) {
  const allowlist = await sendAllowlist(ctx);
  const out = await ctx.db.tx(async (sql) => {
    const s = await sendById(sql, id);
    const tpl = s.template_id ? await templateById(sql, s.template_id) : null;
    const counts = s.status === "sending" || s.status === "sent" || s.status === "cancelled" ? await sendCounts(sql, id) : s.counts ?? {};
    const est = s.status === "draft" || s.status === "scheduled" ? await audienceEstimate(sql, ctx, s.segment_id, allowlist) : null;
    const estimate = est ? publicEstimate(est) : null;
    const messages = await sql<{ id: string; to_email: string | null; status: string; status_reason: string | null; sent_at: Date | null; opened_at: Date | null; first_click_at: Date | null }>`
      select id, to_email, status, status_reason, sent_at, opened_at, first_click_at from one_marketing.messages where send_id = ${id} order by created_at limit 200`;
    return { s, tpl, counts, estimate, messages };
  });
  const footer = await footerInfo(ctx);
  return {
    broadcast: { ...sendJson(out.s), counts: out.counts },
    template: out.tpl ? templateJson(out.tpl) : null,
    problems: [
      ...(out.tpl ? templateProblems(out.tpl, out.s.subject_override) : ["Choose an email to send."]),
      ...(out.s.segment_id ? [] : ["Choose who gets it."]),
      ...(footer.postalAddress ? [] : ["Add your business address. It is shown at the bottom of every email."]),
    ],
    estimate: out.estimate,
    messages: out.messages.map((m) => ({ id: m.id, to: m.to_email, status: m.status, reason: m.status_reason, sentAt: iso(m.sent_at), openedAt: iso(m.opened_at), clickedAt: iso(m.first_click_at) })),
  };
}

async function checkRefs(sql: Sql, input: { templateId?: unknown; segmentId?: unknown; campaignId?: unknown }) {
  const out: { templateId?: string | null; segmentId?: string | null; campaignId?: string | null } = {};
  if (input.templateId !== undefined) {
    if (input.templateId === null || input.templateId === "") out.templateId = null;
    else if (!isUuid(input.templateId)) throw badRequest("Choose an email to send.", { field: "templateId" });
    else out.templateId = (await templateById(sql, input.templateId)).id;
  }
  if (input.segmentId !== undefined) {
    if (input.segmentId === null || input.segmentId === "") out.segmentId = null;
    else if (!isUuid(input.segmentId)) throw badRequest("Choose who gets it.", { field: "segmentId" });
    else out.segmentId = (await segmentById(sql, input.segmentId)).id;
  }
  if (input.campaignId !== undefined) {
    if (input.campaignId === null || input.campaignId === "") out.campaignId = null;
    else {
      const [c] = isUuid(input.campaignId) ? await sql<{ id: string }>`select id from one_marketing.campaigns where id = ${input.campaignId}` : [];
      if (!c) throw badRequest("That campaign doesn't exist.", { field: "campaignId" });
      out.campaignId = c.id;
    }
  }
  return out;
}

type BroadcastInput = { name?: unknown; templateId?: unknown; segmentId?: unknown; campaignId?: unknown; subjectOverride?: unknown };

export async function createBroadcast(ctx: ModuleContext, input: BroadcastInput) {
  ctx.requirePermission(PERM.email);
  const name = cleanText(input.name, 120);
  if (!name) throw badRequest("Give this email a name.", { field: "name" });
  return ctx.db.tx(async (sql) => {
    let refs = await checkRefs(sql, input);
    if (refs.segmentId === undefined) {
      const [all] = await sql<{ id: string }>`select id from one_marketing.segments where system_key = 'all_subscribed'`;
      refs = { ...refs, segmentId: all?.id ?? null };
    }
    const [s] = await sql<SendDb>`insert into one_marketing.email_sends (workspace_id, name, campaign_id, template_id, segment_id, subject_override)
      values (${ctx.workspace.id}, ${name}, ${refs.campaignId ?? null}, ${refs.templateId ?? null}, ${refs.segmentId ?? null}, ${cleanText(input.subjectOverride, 200)})
      returning *`;
    await ctx.audit.log({ action: "marketing.send.created", targetType: "send", targetId: s!.id, data: { name } });
    await ctx.search.index({ type: "send", id: s!.id, title: name, url: ctx.href("email", "broadcasts", s!.id), permission: PERM.view });
    return { broadcast: sendJson(s!) };
  });
}

export async function updateBroadcast(ctx: ModuleContext, id: string, input: BroadcastInput) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    const cur = await sendById(sql, id, true);
    if (cur.status !== "draft") throw new HttpError(409, cur.status === "scheduled" ? "Cancel the schedule before changing this email." : "This email has already gone out.");
    const name = input.name === undefined ? cur.name : cleanText(input.name, 120);
    if (!name) throw badRequest("Give this email a name.", { field: "name" });
    const refs = await checkRefs(sql, input);
    const subj = input.subjectOverride === undefined ? cur.subject_override : cleanText(input.subjectOverride, 200);
    const [s] = await sql<SendDb>`update one_marketing.email_sends set name = ${name},
      template_id = ${refs.templateId === undefined ? cur.template_id : refs.templateId},
      segment_id = ${refs.segmentId === undefined ? cur.segment_id : refs.segmentId},
      campaign_id = ${refs.campaignId === undefined ? cur.campaign_id : refs.campaignId},
      subject_override = ${subj}, updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.send.updated", targetType: "send", targetId: id });
    await ctx.search.index({ type: "send", id, title: name, url: ctx.href("email", "broadcasts", id), permission: PERM.view });
    return { broadcast: sendJson(s!) };
  });
}

export async function deleteBroadcast(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    const s = await sendById(sql, id, true);
    if (s.status === "sending" || s.status === "scheduled") throw new HttpError(409, "Cancel this email before deleting it.");
    if (s.status === "sent") throw new HttpError(409, "Sent emails are kept for your records.");
    await sql`delete from one_marketing.email_sends where id = ${id}`;
    await ctx.audit.log({ action: "marketing.send.deleted", targetType: "send", targetId: id });
    await ctx.search.remove("send", id);
    return { ok: true };
  });
}

async function readyToSend(ctx: ModuleContext, sql: Sql, s: SendDb) {
  if (!s.template_id) throw badRequest("Choose an email to send.");
  if (!s.segment_id) throw badRequest("Choose who gets it.");
  const tpl = await templateById(sql, s.template_id);
  const problems = templateProblems(tpl, s.subject_override);
  if (problems.length) throw badRequest(problems[0]!, problems);
  await segmentById(sql, s.segment_id);
}

/** Send now (when=null) or schedule. Requires the send permission and a complete email + footer address. */
export async function startBroadcast(ctx: ModuleContext, id: string, input: { at?: unknown }) {
  ctx.requirePermission(PERM.send);
  requireAddress(await footerInfo(ctx));
  const allowlist = await sendAllowlist(ctx);
  let at: Date | null = null;
  if (input.at !== undefined && input.at !== null && input.at !== "") {
    at = typeof input.at === "string" ? new Date(input.at) : null;
    if (!at || Number.isNaN(at.getTime())) throw badRequest("Pick a date and time.", { field: "at" });
    // A scheduled time skips the "send now" confirmation, so it must really be later (no silent immediate send).
    if (at.getTime() < Date.now() + 120_000) throw badRequest("Pick a time at least 2 minutes from now, or send it now.", { field: "at" });
    if (at.getTime() > Date.now() + 366 * 86_400_000) throw badRequest("Pick a time within the next year.", { field: "at" });
  }
  return ctx.db.tx(async (sql) => {
    const s = await sendById(sql, id, true);
    if (s.status !== "draft" && s.status !== "scheduled") throw new HttpError(409, "This email has already gone out.");
    await readyToSend(ctx, sql, s);
    if (at) {
      const [u] = await sql<SendDb>`update one_marketing.email_sends set status = 'scheduled', scheduled_at = ${at.toISOString()}, updated_at = now() where id = ${id} returning *`;
      await ctx.audit.log({ action: "marketing.send.scheduled", targetType: "send", targetId: id, data: { at: at.toISOString() } });
      await ctx.jobs.enqueue("marketing.email.tick", {}, { key: `sched:${id}:${at.getTime()}`, runAt: at });
      return { broadcast: sendJson(u!) };
    }
    // Send now: refuse when nobody in the group can get it (agents call this without seeing the screen's count).
    const est = await audienceEstimate(sql, ctx, s.segment_id, allowlist);
    if (!est || est.willSend === 0) throw badRequest("Nobody in this group can get email right now. Add people or choose another group.");
    const [u] = await sql<SendDb>`update one_marketing.email_sends set status = 'sending', scheduled_at = coalesce(scheduled_at, now()), started_at = now(), updated_at = now()
      where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.send.started", targetType: "send", targetId: id, data: { scheduled: false } });
    await ctx.jobs.enqueue("marketing.send.chunk", { sendId: id, offset: 0 }, { key: `${id}:0` });
    await ctx.realtime.publish(`marketing:send:${id}`, { id, status: "sending" });
    return { broadcast: sendJson(u!) };
  });
}

/** Scheduled -> back to draft. Sending -> stopped (people not reached yet don't get it). */
export async function cancelBroadcast(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.send);
  return ctx.db.tx(async (sql) => {
    const s = await sendById(sql, id, true);
    if (s.status === "scheduled") {
      const [u] = await sql<SendDb>`update one_marketing.email_sends set status = 'draft', scheduled_at = null, updated_at = now() where id = ${id} returning *`;
      await ctx.audit.log({ action: "marketing.send.unscheduled", targetType: "send", targetId: id });
      await ctx.realtime.publish(`marketing:send:${id}`, { id, status: "draft" });
      return { broadcast: sendJson(u!) };
    }
    if (s.status !== "sending") throw new HttpError(409, "Only a scheduled or sending email can be stopped.");
    await sql`update one_marketing.messages set status = 'suppressed', status_reason = 'cancelled' where send_id = ${id} and status = 'queued'`;
    const counts = await sendCounts(sql, id);
    const [u] = await sql<SendDb>`update one_marketing.email_sends set status = 'cancelled', finished_at = now(), counts = ${sql.json(counts)}, updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.send.cancelled", targetType: "send", targetId: id, data: counts });
    await ctx.realtime.publish(`marketing:send:${id}`, { id, status: "cancelled" });
    return { broadcast: sendJson(u!) };
  });
}

export async function testBroadcast(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  const s = await ctx.db.tx((sql) => sendById(sql, id));
  if (!s.template_id) throw badRequest("Choose an email to send.");
  return sendTest(ctx, { templateId: s.template_id, subject: s.subject_override, sendId: s.id });
}

/* ───────── sequences ───────── */


const stepJson = (p: StepDb) => ({ id: p.id, position: p.position, delayMinutes: p.delay_minutes, templateId: p.template_id });
const seqJson = (s: SequenceDb, steps: StepDb[]) => ({
  id: s.id, name: s.name, campaignId: s.campaign_id, trigger: s.trigger ?? { type: "manual" }, exitOn: s.exit_on ?? [], status: s.status,
  steps: steps.filter((p) => p.sequence_id === s.id).sort((a, b) => a.position - b.position).map(stepJson),
  createdAt: iso(s.created_at), updatedAt: iso(s.updated_at),
});
export type SequenceJson = ReturnType<typeof seqJson>;

function cleanTrigger(v: unknown): Trigger {
  const t = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  switch (t.type) {
    case "form": return { type: "form", formId: typeof t.formId === "string" ? t.formId : "" };
    case "segment_join": return { type: "segment_join", segmentId: typeof t.segmentId === "string" ? t.segmentId : "" };
    case "crm_stage": return { type: "crm_stage", stage: typeof t.stage === "string" ? t.stage.trim().slice(0, 80) : "" };
    case "manual": case undefined: return { type: "manual" };
    default: throw badRequest("Choose what starts this sequence.", { field: "trigger" });
  }
}

async function checkTriggerRefs(sql: Sql, t: Trigger) {
  if (t.type === "form" && t.formId) {
    const [f] = isUuid(t.formId) ? await sql`select id from one_marketing.forms where id = ${t.formId}` : [];
    if (!f) throw badRequest("That form doesn't exist.", { field: "trigger" });
  }
  if (t.type === "segment_join" && t.segmentId) {
    if (!isUuid(t.segmentId)) throw badRequest("That segment doesn't exist.", { field: "trigger" });
    const seg = await segmentById(sql, t.segmentId);
    if (seg.kind !== "static") throw badRequest("Pick a list segment: rule segments have no moment when someone joins.", { field: "trigger" });
  }
}

function cleanExitOn(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [];
  const out = new Set<string>(["unsubscribed"]);
  for (const x of list) if (x === "deal_won" || x === "replied") out.add(x);
  return [...out];
}

export async function listSequences(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    // W3 speed: three independent reads, sent together (steps of all sequences; the list is capped below).
    const [rows, steps, counts] = await Promise.all([
      sql<SequenceDb>`select * from one_marketing.sequences order by created_at desc limit 500`,
      sql<StepDb>`select id, sequence_id, position, delay_minutes, template_id from one_marketing.sequence_steps
        where sequence_id in (select id from one_marketing.sequences order by created_at desc limit 500) order by sequence_id, position`,
      sql<{ sequence_id: string; active: number; total: number }>`select sequence_id, count(*) filter (where status = 'active')::int active, count(*)::int total
      from one_marketing.enrollments group by sequence_id`,
    ]);
    return rows.map((r) => ({ ...seqJson(r, steps), enrolled: counts.find((c) => c.sequence_id === r.id) ?? { active: 0, total: 0 } }));
  });
}

export async function getSequence(ctx: ModuleContext, id: string) {
  // W3 speed: statements in a transaction run one after another (~2 round trips each), so everything the sequence
  // screen shows is ONE statement (lists as json; timestamps normalised below).
  const [r] = await ctx.db.tx((sql) => sql<{ seq: SequenceDb & { agent_action: { agentId: string; message: string } | null } | null; steps: StepDb[] | null;
    enr: { id: string; contact_id: string; email: string | null; status: string; exit_reason: string | null; next_run_at: string | null; sent: number }[] | null;
    stats: { step_id: string; sent: number; opened: number; clicked: number }[] | null; agent: AgentLogRow[] | null }>`select
    (select row_to_json(x) from (select id, name, campaign_id, trigger, exit_on, status, created_at, updated_at, agent_action from one_marketing.sequences where id = ${id}) x) as seq,
    (select json_agg(x order by x.position) from (select id, sequence_id, position, delay_minutes, template_id from one_marketing.sequence_steps where sequence_id = ${id}) x) as steps,
    (select json_agg(x) from (select e.id, e.contact_id, c.email, e.status, e.exit_reason, e.next_run_at, coalesce(array_length(e.sent_step_ids, 1), 0)::int sent
      from one_marketing.enrollments e left join one_marketing.contacts c on c.id = e.contact_id where e.sequence_id = ${id} order by e.created_at desc limit 200) x) as enr,
    (select json_agg(x) from (select m.step_id, count(*) filter (where m.status in ('sent','delivered'))::int sent, count(m.opened_at)::int opened, count(m.first_click_at)::int clicked
      from one_marketing.messages m join one_marketing.enrollments e on e.id = m.enrollment_id where e.sequence_id = ${id} group by m.step_id) x) as stats,
    (select json_agg(x order by x.created_at desc) from (${agentLogSelect(sql, id)}) x) as agent`);
  if (!r?.seq) throw notFound("Sequence not found.");
  const s = { ...r.seq, created_at: isoTs(r.seq.created_at)!, updated_at: isoTs(r.seq.updated_at)! }, steps = r.steps ?? [];
  return {
    sequence: seqJson(s, steps),
    problems: validateSequence(toDomainSequence(s, steps)),
    stepStats: Object.fromEntries((r.stats ?? []).map((x) => [x.step_id, { sent: x.sent, opened: x.opened, clicked: x.clicked }])),
    enrollments: (r.enr ?? []).map((e) => ({ id: e.id, contactId: e.contact_id, email: e.email, status: e.status, exitReason: e.exit_reason, nextRunAt: isoTs(e.next_run_at), stepsSent: e.sent })),
    agentAction: s.agent_action ?? null,
    agentMessages: (r.agent ?? []).map((m) => ({
      id: m.id, agentName: m.agent_name, text: m.text, status: m.status, statusMessage: m.status_message, url: m.url, contactId: m.contact_id, email: m.email,
      replyStatus: m.reply_status, replyText: m.reply_text, replyUrl: m.reply_url, repliedAt: isoTs(m.replied_at), createdAt: isoTs(m.created_at),
    })),
  };
}

/** json timestamps come in Postgres' text format: normalise to ISO. */
const isoTs = (v: unknown): string | null => (v == null ? null : new Date(String(v)).toISOString());

type SequenceInput = { name?: unknown; trigger?: unknown; exitOn?: unknown; campaignId?: unknown; steps?: unknown };

export async function createSequence(ctx: ModuleContext, input: SequenceInput) {
  ctx.requirePermission(PERM.email);
  const name = cleanText(input.name, 120);
  if (!name) throw badRequest("Give the sequence a name.", { field: "name" });
  const trigger = cleanTrigger(input.trigger);
  const exitOn = cleanExitOn(input.exitOn ?? ["unsubscribed", "deal_won"]);
  const { id } = await ctx.db.tx(async (sql) => {
    await checkTriggerRefs(sql, trigger);
    const refs = await checkRefs(sql, { campaignId: input.campaignId });
    const [s] = await sql<SequenceDb>`insert into one_marketing.sequences (workspace_id, name, campaign_id, trigger, exit_on)
      values (${ctx.workspace.id}, ${name}, ${refs.campaignId ?? null}, ${sql.json(trigger)}, ${exitOn}) returning *`;
    await ctx.audit.log({ action: "marketing.sequence.created", targetType: "sequence", targetId: s!.id, data: { name, trigger: trigger.type } });
    await ctx.search.index({ type: "sequence", id: s!.id, title: name, url: ctx.href("email", "sequences", s!.id), permission: PERM.view });
    return s!;
  });
  if (input.steps !== undefined) await updateSequence(ctx, id, { steps: input.steps });
  return getSequence(ctx, id);
}

/** Steps arrive as the full ordered list; existing ids are kept so contacts never get a step twice. */
async function replaceSteps(sql: Sql, ctx: ModuleContext, seqId: string, raw: unknown) {
  if (!Array.isArray(raw)) throw badRequest("Steps must be a list.");
  if (raw.length > MAX_STEPS) throw badRequest(`A sequence can have at most ${MAX_STEPS} emails.`);
  const current = await stepsOf(sql, [seqId]);
  const keep = new Set<string>();
  const wanted = raw.map((r, i) => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" && current.some((c) => c.id === o.id) ? o.id : null;
    if (id) keep.add(id);
    const delay = Math.floor(Number(o.delayMinutes));
    if (!Number.isFinite(delay) || delay < 0 || delay > MAX_DELAY_MINUTES) throw badRequest(`Email ${i + 1}: the wait must be between 0 and 365 days.`);
    if (!isUuid(o.templateId)) throw badRequest(`Email ${i + 1}: choose an email.`);
    return { id, position: i, delayMinutes: delay, templateId: o.templateId };
  });
  for (const w of wanted) await templateById(sql, w.templateId);
  // Free positions first (the unique constraint is deferred, but deletes must happen before new ids take a slot).
  const drop = current.filter((c) => !keep.has(c.id)).map((c) => c.id);
  if (drop.length) await sql`delete from one_marketing.sequence_steps where id = any(${drop}::uuid[])`;
  for (const w of wanted) {
    if (w.id) {
      await sql`update one_marketing.sequence_steps set position = ${w.position}, delay_minutes = ${w.delayMinutes}, template_id = ${w.templateId} where id = ${w.id}`;
    } else {
      await sql`insert into one_marketing.sequence_steps (workspace_id, sequence_id, position, delay_minutes, template_id)
        values (${ctx.workspace.id}, ${seqId}, ${w.position}, ${w.delayMinutes}, ${w.templateId})`;
    }
  }
}

export async function updateSequence(ctx: ModuleContext, id: string, input: SequenceInput) {
  ctx.requirePermission(PERM.email);
  await ctx.db.tx(async (sql) => {
    const cur = await sequenceById(sql, id);
    const name = input.name === undefined ? cur.name : cleanText(input.name, 120);
    if (!name) throw badRequest("Give the sequence a name.", { field: "name" });
    const trigger = input.trigger === undefined ? cur.trigger : cleanTrigger(input.trigger);
    if (input.trigger !== undefined) await checkTriggerRefs(sql, trigger);
    const exitOn = input.exitOn === undefined ? cur.exit_on : cleanExitOn(input.exitOn);
    const refs = await checkRefs(sql, { campaignId: input.campaignId });
    await sql`update one_marketing.sequences set name = ${name}, trigger = ${sql.json(trigger)}, exit_on = ${exitOn},
      campaign_id = ${refs.campaignId === undefined ? cur.campaign_id : refs.campaignId}, updated_at = now() where id = ${id}`;
    if (input.steps !== undefined) await replaceSteps(sql, ctx, id, input.steps);
    if (cur.status === "active") {
      const errors = validateSequence(toDomainSequence({ ...cur, trigger }, await stepsOf(sql, [id])));
      if (errors.length) throw badRequest(`This sequence is on: ${errors[0]!.charAt(0).toLowerCase()}${errors[0]!.slice(1)}`, errors);
    }
    await ctx.audit.log({ action: "marketing.sequence.updated", targetType: "sequence", targetId: id });
    await ctx.search.index({ type: "sequence", id, title: name, url: ctx.href("email", "sequences", id), permission: PERM.view });
  });
  return getSequence(ctx, id);
}

export async function setSequenceStatus(ctx: ModuleContext, id: string, to: "active" | "paused") {
  ctx.requirePermission(to === "active" ? PERM.send : PERM.email);
  if (to === "active") requireAddress(await footerInfo(ctx));
  await ctx.db.tx(async (sql) => {
    const cur = await sequenceById(sql, id);
    const steps = await stepsOf(sql, [id]);
    const seq = toDomainSequence(cur, steps);
    const r = transitionSequence(seq, to);
    if (!r.ok) throw badRequest(to === "active" && cur.status === "active" ? "This sequence is already on." : r.error);
    if (to === "active") {
      for (const p of steps) {
        const problems = templateProblems(await templateById(sql, p.template_id));
        if (problems.length) throw badRequest(`Email ${p.position + 1}: ${problems[0]}`, problems);
      }
    }
    await sql`update one_marketing.sequences set status = ${to}, updated_at = now() where id = ${id}`;
    await ctx.audit.log({ action: to === "active" ? "marketing.sequence.activated" : "marketing.sequence.paused", targetType: "sequence", targetId: id });
    if (to === "active") await ctx.jobs.enqueue("marketing.email.tick", {}, { key: `seq-on:${id}` });
  });
  return getSequence(ctx, id);
}

export async function deleteSequence(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    const s = await sequenceById(sql, id);
    if (s.status === "active") throw new HttpError(409, "Turn this sequence off before deleting it.");
    await sql`delete from one_marketing.sequences where id = ${id}`;
    await ctx.audit.log({ action: "marketing.sequence.deleted", targetType: "sequence", targetId: id });
    await ctx.search.remove("sequence", id);
    return { ok: true };
  });
}

/** Add people by hand (works for any trigger). Only subscribed people will actually get the emails. */
export async function enrollPeople(ctx: ModuleContext, id: string, input: { contactIds?: unknown; emails?: unknown }) {
  ctx.requirePermission(PERM.send);
  return ctx.db.tx(async (sql) => {
    const s = await sequenceById(sql, id);
    if (s.status !== "active") throw badRequest("Turn the sequence on first.");
    const ids = new Set<string>(Array.isArray(input.contactIds) ? input.contactIds.filter(isUuid) : []);
    const emails = (Array.isArray(input.emails) ? input.emails : typeof input.emails === "string" ? input.emails.split(/[\s,;]+/) : [])
      .map(normalizeEmail).filter((e): e is string => !!e);
    if (emails.length) for (const f of await sql<{ id: string }>`select id from one_marketing.contacts where email = any(${emails}::text[]) and archived_at is null`) ids.add(f.id);
    if (!ids.size) throw badRequest("Choose at least one contact who is in your audience.");
    let added = 0;
    for (const cid of ids) if (await enrollContact(sql, ctx, s, cid)) added++;
    return { added, alreadyIn: ids.size - added };
  });
}

/* ───────── pickers ───────── */

export async function emailOptions(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    // W3 speed: one statement (see getSequence).
    const [r] = await sql<{ templates: { id: string; name: string }[] | null; segments: { id: string; name: string; kind: string }[] | null; campaigns: { id: string; name: string }[] | null; forms: { id: string; name: string }[] | null }>`select
      (select json_agg(x) from (select id, name from one_marketing.email_templates order by updated_at desc limit 500) x) as templates,
      (select json_agg(x) from (select id, name, kind from one_marketing.segments order by system_key nulls last, name limit 500) x) as segments,
      (select json_agg(x) from (select id, name from one_marketing.campaigns where status <> 'archived' order by created_at desc limit 200) x) as campaigns,
      (select json_agg(x) from (select id, name from one_marketing.forms order by created_at desc limit 200) x) as forms`;
    return { templates: r?.templates ?? [], segments: r?.segments ?? [], campaigns: r?.campaigns ?? [], forms: r?.forms ?? [] };
  });
}

export { triggerMatches };
