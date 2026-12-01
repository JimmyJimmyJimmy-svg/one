/** Reports (non-AI) and research / AI assists (gated). */
import type { ModuleContext } from "@one/contract";
import { averageCycleDays, stageConversion, stageTotals, winRate, type Stage } from "../domain/index.ts";
import { badRequest, notFound, oneOf, uuid } from "./http.ts";
import { canSee, P, requireEditOf, viewScope } from "./perm.ts";
import { contactName, type Row } from "./records.ts";
import { ensureDefaultPipeline } from "./deals.ts";

export async function reports(ctx: ModuleContext, opts: { pipelineId?: string | null; days?: number }) {
  ctx.requirePermission(P.reports);
  const scope = viewScope(ctx);
  const days = Math.min(Math.max(opts.days ?? 90, 7), 730);
  const to = new Date(), from = new Date(to.getTime() - days * 86_400_000);
  const currency = (await ctx.business()).currency || "USD";
  return ctx.db.tx(async (sql) => {
    const pid = opts.pipelineId ?? (await ensureDefaultPipeline(sql));
    const stagesRows = await sql<Row>`select * from one_crm.stages where pipeline_id = ${pid} order by position`;
    const stages: Stage[] = stagesRows.map((s) => ({ id: s.id, pipelineId: s.pipeline_id, name: s.name, position: s.position, probability: s.probability, kind: s.kind, rotDays: s.rot_days }));
    const deals = await sql<Row>`select id, stage_id, status, amount_cents, currency, created_at, closed_at, owner_id from one_crm.deals where pipeline_id = ${pid} and deleted_at is null ${scope ? sql`and owner_id = ${scope}` : sql``}`;
    const open = deals.filter((d) => d.status === "open");
    const totals = stageTotals(stages, open.map((d) => ({ id: d.id, stageId: d.stage_id, amountMinor: d.amount_cents == null ? null : Number(d.amount_cents), currency: d.currency })), currency);
    const closed = deals.map((d) => ({ status: d.status, createdAt: new Date(d.created_at), closedAt: d.closed_at ? new Date(d.closed_at) : null }));
    const history = await sql<Row>`select h.deal_id, h.from_stage_id, h.to_stage_id, h.changed_by, h.changed_at from one_crm.stage_history h join one_crm.deals d on d.id = h.deal_id where d.pipeline_id = ${pid} and d.created_at >= ${from} ${scope ? sql`and d.owner_id = ${scope}` : sql``} order by h.changed_at`;
    const initial = new Map<string, string>();
    for (const h of history) if (h.from_stage_id === null && !initial.has(h.deal_id)) initial.set(h.deal_id, h.to_stage_id);
    const conversion = stageConversion(stages, history.filter((h) => h.from_stage_id !== null).map((h) => ({ dealId: h.deal_id, fromStageId: h.from_stage_id, toStageId: h.to_stage_id, changedBy: h.changed_by, changedAt: h.changed_at })), initial);
    const activities = await sql<Row>`select coalesce(created_by::text, 'system') as who, type, count(distinct coalesce(meta->>'group', id::text))::int as n from one_crm.activities where occurred_at >= ${from} and deleted_at is null and type in ('note','call','meeting','task','email','sms','telegram') group by 1, 2`;
    const sequences = await sql<Row>`select s.id, s.name,
        count(distinct e.id)::int as enrolled,
        count(m.id) filter (where m.direction = 'out' and m.status in ('sent','suppressed'))::int as sent,
        count(distinct e.id) filter (where e.status = 'replied')::int as replied,
        count(distinct e.id) filter (where e.status = 'bounced')::int as bounced,
        count(distinct e.id) filter (where e.status = 'unsubscribed')::int as unsubscribed
      from one_crm.sequences s left join one_crm.enrollments e on e.sequence_id = s.id and e.enrolled_at >= ${from}
      left join one_crm.messages m on m.enrollment_id = e.id where s.status <> 'archived' group by s.id, s.name order by s.name`;
    const members = new Map((await ctx.members()).map((m) => [m.principal.id, m.principal.name]));
    const byOwner = new Map<string, Record<string, number>>();
    for (const a of activities) {
      const name = members.get(a.who) ?? (a.who === "system" ? "System" : "Former member");
      const r = byOwner.get(name) ?? {};
      r[a.type] = (r[a.type] ?? 0) + a.n;
      byOwner.set(name, r);
    }
    return {
      range: { from: from.toISOString(), to: to.toISOString(), days }, currency, pipelineId: pid, stages: stagesRows,
      pipelineValue: totals.stages, skippedCurrency: totals.skippedCurrency.length,
      winRate: winRate(closed, from, to), cycleDays: averageCycleDays(closed, from, to),
      wonCount: closed.filter((d) => d.status === "won" && d.closedAt && d.closedAt >= from).length,
      conversion, activities: [...byOwner.entries()].map(([name, counts]) => ({ name, ...counts })), sequences,
    };
  });
}

// ── Research (AI gate) ──────────────────────────────────────────────────────────────────────────

export async function research(ctx: ModuleContext, b: Record<string, unknown>) {
  const kind = oneOf(b.targetKind, ["company", "contact"] as const, "targetKind");
  const id = uuid(b.targetId, "targetId");
  ctx.requirePermission(P.edit);
  await ctx.ai.require("crm.research"); // free tier -> 402 with upgrade surface; no job row is created
  const target = await ctx.db.tx(async (sql) => {
    const [t] = kind === "company"
      ? await sql<Row>`select * from one_crm.companies where id = ${id} and deleted_at is null`
      : await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${id} and c.deleted_at is null`;
    if (!t || !canSee(ctx, t.owner_id)) throw notFound("Record not found.");
    return t;
  });
  let result: { fields: Record<string, string>; sources: string[]; method: string } | null = null, error: string | null = null;
  try {
    result = kind === "company"
      ? await ctx.integrations.enrichment.enrichCompany({ name: target.name, domain: target.domain ?? undefined })
      : await ctx.integrations.enrichment.enrichPerson({ name: contactName(target), email: target.email ?? undefined, company: target.company_name ?? undefined });
  } catch (e) { error = String((e as Error)?.message ?? e).slice(0, 300); }
  return ctx.db.tx(async (sql) => {
    const [job] = await sql<Row>`insert into one_crm.research_jobs (workspace_id, target_kind, target_id, status, method, result, sources, error)
      values (one.current_workspace_id(), ${kind}, ${id}, ${result ? "done" : "failed"}, ${result?.method ?? null}, ${sql.json(result?.fields ?? {}) as any}, ${sql.json(result?.sources ?? []) as any}, ${error}) returning *`;
    await ctx.audit.log({ action: "crm.research.ran", targetType: kind, targetId: id, data: { status: job!.status } });
    return job!;
  });
}

const COMPANY_FIELDS = new Set(["industry", "size_band", "website", "phone", "address", "description", "domain"]);
const CONTACT_FIELDS = new Set(["title", "phone", "timezone"]);

/** Apply the fields the user ticked from a research result. */
export async function acceptResearch(ctx: ModuleContext, jobId: string, fields: string[]) {
  uuid(jobId, "id");
  if (!Array.isArray(fields) || fields.length === 0) throw badRequest("Pick at least one field.");
  return ctx.db.tx(async (sql) => {
    const [job] = await sql<Row>`select * from one_crm.research_jobs where id = ${jobId} and status = 'done'`;
    if (!job) throw notFound("Research result not found.");
    const allowed = job.target_kind === "company" ? COMPANY_FIELDS : CONTACT_FIELDS;
    const set: Record<string, unknown> = {};
    for (const f of fields) if (allowed.has(f) && typeof job.result?.[f] === "string") set[f] = String(job.result[f]).slice(0, 2000);
    if (!Object.keys(set).length) throw badRequest("Nothing to apply.");
    const table = job.target_kind === "company" ? sql`one_crm.companies` : sql`one_crm.contacts`;
    const [t] = await sql<Row>`select owner_id from ${table} where id = ${job.target_id}`;
    requireEditOf(ctx, t?.owner_id);
    const full = { ...set, enrichment: sql.json({ ...job.result, sources: job.sources, accepted: Object.keys(set) }), updated_at: new Date() };
    await sql`update ${table} set ${sql(full as Record<string, unknown>, ...Object.keys(full)) as any} where id = ${job.target_id}`;
    await sql`update one_crm.research_jobs set accepted_at = now(), accepted_by = ${ctx.principal.id} where id = ${jobId}`;
    await ctx.audit.log({ action: "crm.research.accepted", targetType: job.target_kind, targetId: job.target_id, data: { fields: Object.keys(set) } });
    return { ok: true, applied: Object.keys(set) };
  });
}

/** AI writing help for a message (gated). Never sends. */
export async function writeAssist(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.send);
  await ctx.ai.require("crm.write_assist");
  const channel = oneOf(b.channel, ["email", "sms", "telegram"] as const, "channel", "email");
  const contactId = b.contactId ? uuid(b.contactId, "contactId") : null;
  const draft = typeof b.draft === "string" ? b.draft.slice(0, 10_000) : "";
  const goal = typeof b.goal === "string" ? b.goal.slice(0, 2000) : "";
  const contact = contactId ? await ctx.db.tx(async (sql) => (await sql<Row>`select c.first_name, c.last_name, c.title, co.name as company from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${contactId}`)[0]) : null;
  const business = await ctx.business();
  const res = await ctx.ai.complete({
    feature: "crm.write_assist", maxTokens: 800,
    system: `You write short, friendly, specific sales ${channel === "email" ? "emails" : "messages"} for ${business.name}.${business.brandVoice ? ` Voice: ${business.brandVoice}.` : ""} ${channel === "sms" ? "Under 300 characters." : ""} Output only the message${channel === "email" ? ' as JSON {"subject":"…","body":"…"}' : ""}.`,
    messages: [{ role: "user", content: `Recipient: ${contact ? `${contactName(contact)}${contact.title ? `, ${contact.title}` : ""}${contact.company ? ` at ${contact.company}` : ""}` : "unknown"}\nGoal: ${goal || "follow up"}\nDraft: ${draft || "(none)"}` }],
  });
  if (channel === "email") {
    try { const m = res.text.match(/\{[\s\S]*\}/); const j = m ? JSON.parse(m[0]) : null; if (j?.body) return { subject: String(j.subject ?? ""), body: String(j.body) }; } catch { /* fall through */ }
  }
  return { subject: null, body: res.text };
}
