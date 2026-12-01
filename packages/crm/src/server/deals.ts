/** Pipelines, stages, deals (board), activities and tasks. */
import type { ModuleContext, Sql } from "@one/contract";
import { moveDeal, positionBetween, stageTotals, validatePipeline, type DealState, type DomainEvent, type Stage } from "../domain/index.ts";
import { badRequest, HttpError, iso, notFound, oneOf, optInt, optMoneyCents, optStr, optUuid, str, uuid } from "./http.ts";
import { canSee, ownerChangeAllowed, P, requireEditOf, seesUnowned, viewScope } from "./perm.ts";
import { contactName, type Row } from "./records.ts";

export const DEFAULT_STAGES: { name: string; probability: number; kind: "open" | "won" | "lost"; rotDays?: number }[] = [
  { name: "Lead in", probability: 10, kind: "open", rotDays: 14 },
  { name: "Qualified", probability: 30, kind: "open", rotDays: 14 },
  { name: "Proposal", probability: 60, kind: "open", rotDays: 10 },
  { name: "Negotiation", probability: 80, kind: "open", rotDays: 10 },
  { name: "Won", probability: 100, kind: "won" },
  { name: "Lost", probability: 0, kind: "lost" },
];

const toStage = (s: Row): Stage => ({ id: s.id, pipelineId: s.pipeline_id, name: s.name, position: s.position, probability: s.probability, kind: s.kind, rotDays: s.rot_days });
const toDeal = (d: Row): DealState => ({
  id: d.id, pipelineId: d.pipeline_id, stageId: d.stage_id, status: d.status, amountMinor: d.amount_cents == null ? null : Number(d.amount_cents),
  currency: d.currency, ownerId: d.owner_id, companyId: d.company_id, primaryContactId: d.primary_contact_id, title: d.title,
  lostReason: d.lost_reason, stageEnteredAt: new Date(d.stage_entered_at), closedAt: d.closed_at ? new Date(d.closed_at) : null,
});

/**
 * Create the default pipeline once per workspace (idempotent; onActivate + first visit). One statement: the pipeline
 * and its stages go in together, and an existing default is returned as is (each DB round trip costs ~100 ms).
 */
export async function ensureDefaultPipeline(sql: Sql): Promise<string> {
  const stages = DEFAULT_STAGES.map((s, i) => ({ name: s.name, position: i, probability: s.probability, kind: s.kind, rot_days: s.rotDays ?? null }));
  const [r] = await sql<Row>`
    with ex as (select id from one_crm.pipelines where is_default and archived_at is null limit 1),
    np as (
      insert into one_crm.pipelines (workspace_id, name, position, is_default)
      select one.current_workspace_id(), 'Sales', 0, true where not exists (select 1 from ex)
      on conflict (workspace_id) where is_default do nothing returning id),
    st as (
      insert into one_crm.stages (workspace_id, pipeline_id, name, position, probability, kind, rot_days)
      select one.current_workspace_id(), np.id, x.name, x.position, x.probability, x.kind, x.rot_days
      from np, jsonb_to_recordset(${sql.json(stages)}::jsonb) as x(name text, position int, probability int, kind text, rot_days int)
      returning 1)
    select coalesce((select id from ex), (select id from np), (select id from one_crm.pipelines where is_default limit 1)) as id,
      (select count(*) from st)::int as stages_added`;
  if (r?.id) return r.id;
  // Lost a race with a concurrent first setup: its default became visible only after this statement's snapshot.
  return (await sql<Row>`select id from one_crm.pipelines where is_default`)[0]!.id;
}

export async function listPipelines(ctx: ModuleContext) {
  viewScope(ctx);
  return ctx.db.tx(async (sql) => {
    await ensureDefaultPipeline(sql);
    const pipelines = await sql<Row>`select * from one_crm.pipelines where archived_at is null order by is_default desc, position, created_at`;
    const stages = await sql<Row>`select * from one_crm.stages where pipeline_id in (select id from one_crm.pipelines where archived_at is null) order by position`;
    return pipelines.map((p) => ({ ...p, stages: stages.filter((s) => s.pipeline_id === p.id) }));
  });
}

/**
 * The board page in ONE statement (W3 speed: core counts sequential round trips per page): pipelines with their
 * stages, the chosen pipeline, and its deals come back as one JSON row; the business currency loads alongside.
 * `want` that isn't a live pipeline falls back to the default. JSON values: ids/text as is, timestamps as ISO
 * strings, amount_cents as a number (callers use Number()/new Date()).
 */
export async function boardView(ctx: ModuleContext, want: string | null) {
  const scope = viewScope(ctx);
  const unowned = scope && seesUnowned(ctx);
  const [data, business] = await Promise.all([ctx.db.tx(async (sql) => {
    const read = async () => (await sql<Row>`
      with pl as (
        select p.*, coalesce((select json_agg(s order by s.position) from one_crm.stages s where s.pipeline_id = p.id), '[]'::json) as stages
        from one_crm.pipelines p where p.archived_at is null),
      pick as (select coalesce((select id from pl where id::text = ${want ?? ""}), (select id from pl where is_default limit 1)) as id)
      select
        (select coalesce(json_agg(pl order by pl.is_default desc, pl.position, pl.created_at), '[]'::json) from pl) as pipelines,
        (select id from pick) as pipeline_id,
        (select coalesce(json_agg(x order by x.board_position, x.created_at), '[]'::json) from (
          select d.*, co.name as company_name, co.owner_id as company_owner_id, c.owner_id as contact_owner_id, c.first_name, c.last_name, c.email as contact_email,
            (select min(a.due_at) from one_crm.activities a where a.deal_id = d.id and a.type = 'task' and a.completed_at is null and a.deleted_at is null) as next_task_at,
            (select max(a.occurred_at) from one_crm.activities a where a.deal_id = d.id and a.deleted_at is null) as last_activity_at
          from one_crm.deals d left join one_crm.companies co on co.id = d.company_id left join one_crm.contacts c on c.id = d.primary_contact_id
          where d.pipeline_id = (select id from pick) and d.deleted_at is null
            and (d.status = 'open' or d.closed_at > now() - interval '30 days')
            ${scope ? sql`and (d.owner_id = ${scope}${unowned ? sql` or d.owner_id is null` : sql``})` : sql``}
        ) x) as deals`)[0]!;
    let r = await read();
    if (!r.pipeline_id) { await ensureDefaultPipeline(sql); r = await read(); } // first visit only
    const pipelines = r.pipelines as Row[];
    const pipeline = pipelines.find((p) => p.id === r.pipeline_id)!;
    const deals = r.deals as Row[];
    for (const d of deals) hideUnseenLinks(ctx, d);
    return { pipelines, pipeline, stages: pipeline.stages as Row[], deals };
  }), ctx.business()]);
  const currency = business.currency || "USD";
  const totals = stageTotals(data.stages.map(toStage), data.deals.map((d) => ({ id: d.id, stageId: d.stage_id, amountMinor: d.amount_cents == null ? null : Number(d.amount_cents), currency: d.currency })), currency);
  return { ...data, totals, currency };
}

/** Board data for one pipeline: stages with totals + open/recently closed deals. */
export async function board(ctx: ModuleContext, pipelineId: string | null, opts: { ownerId?: string | null } = {}) {
  const scope = viewScope(ctx);
  return ctx.db.tx(async (sql) => {
    const defId = await ensureDefaultPipeline(sql);
    const pid = pipelineId ?? defId;
    const [p] = await sql<Row>`select * from one_crm.pipelines where id = ${pid} and archived_at is null`;
    if (!p) throw notFound("Pipeline not found.");
    const stages = await sql<Row>`select * from one_crm.stages where pipeline_id = ${pid} order by position`;
    const owner = scope ?? opts.ownerId ?? null;
    const deals = await sql<Row>`select d.*, co.name as company_name, co.owner_id as company_owner_id, c.owner_id as contact_owner_id, c.first_name, c.last_name, c.email as contact_email,
        (select min(a.due_at) from one_crm.activities a where a.deal_id = d.id and a.type = 'task' and a.completed_at is null and a.deleted_at is null) as next_task_at,
        (select max(a.occurred_at) from one_crm.activities a where a.deal_id = d.id and a.deleted_at is null) as last_activity_at
      from one_crm.deals d left join one_crm.companies co on co.id = d.company_id left join one_crm.contacts c on c.id = d.primary_contact_id
      where d.pipeline_id = ${pid} and d.deleted_at is null
        and (d.status = 'open' or d.closed_at > now() - interval '30 days')
        ${owner ? sql`and (d.owner_id = ${owner}${scope && seesUnowned(ctx) ? sql` or d.owner_id is null` : sql``})` : sql``}
      order by d.board_position, d.created_at`;
    for (const d of deals) hideUnseenLinks(ctx, d);
    const currency = (await ctx.business()).currency || "USD";
    const totals = stageTotals(stages.map(toStage), deals.map((d) => ({ id: d.id, stageId: d.stage_id, amountMinor: d.amount_cents == null ? null : Number(d.amount_cents), currency: d.currency })), currency);
    return { pipeline: p, stages, deals, totals, currency };
  });
}

function parseDealInput(b: Record<string, unknown>, partial: boolean) {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const out: Record<string, unknown> = {};
  if (!partial || has("title")) out.title = str(b.title, "Title", 200);
  if (!partial || has("amount")) out.amount_cents = optMoneyCents(b.amount, "Amount");
  if (has("amountCents")) out.amount_cents = optInt(b.amountCents, "amountCents");
  if (!partial || has("currency")) { const c = optStr(b.currency, 3)?.toUpperCase() ?? null; if (c && !/^[A-Z]{3}$/.test(c)) throw badRequest("Currency must be a 3-letter code."); if (c || !partial) out.currency = c; }
  if (!partial || has("expectedCloseOn")) { const d = optStr(b.expectedCloseOn, 10); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw badRequest("Expected close must be a date."); out.expected_close_on = d; }
  if (!partial || has("companyId")) out.company_id = optUuid(b.companyId, "companyId");
  if (!partial || has("primaryContactId")) out.primary_contact_id = optUuid(b.primaryContactId, "primaryContactId");
  if (!partial || has("ownerId")) out.owner_id = optUuid(b.ownerId, "ownerId");
  return out;
}

export async function createDeal(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.edit);
  const i = parseDealInput(b, false);
  i.owner_id = i.owner_id ?? ctx.principal.id;
  if (i.owner_id !== ctx.principal.id && !ctx.can(P.editAll)) throw new HttpError(403, "You can only create deals you own.");
  const business = await ctx.business();
  i.currency = i.currency ?? (business.currency || "USD");
  return ctx.db.tx(async (sql) => {
    const defId = await ensureDefaultPipeline(sql);
    const pipelineId = optUuid(b.pipelineId, "pipelineId") ?? defId;
    const stages = (await sql<Row>`select * from one_crm.stages where pipeline_id = ${pipelineId} order by position`).map(toStage);
    if (!stages.length) throw badRequest("Pipeline not found.");
    const stageId = optUuid(b.stageId, "stageId") ?? stages.find((s) => s.kind === "open")!.id;
    const stage = stages.find((s) => s.id === stageId);
    if (!stage) throw badRequest("That stage is not in this pipeline.");
    if (stage.kind !== "open") throw badRequest("New deals start in an open stage.");
    await assertLinks(sql, i.company_id as string | null, i.primary_contact_id as string | null);
    if (!i.company_id && i.primary_contact_id) {
      const [c] = await sql<Row>`select company_id from one_crm.contacts where id = ${i.primary_contact_id as string}`;
      i.company_id = c?.company_id ?? null;
    }
    const [last] = await sql<Row>`select max(board_position) as m from one_crm.deals where stage_id = ${stageId} and deleted_at is null`;
    const pos = positionBetween(last?.m == null ? null : Number(last.m), null);
    const [d] = await sql<Row>`insert into one_crm.deals ${sql({ workspace_id: ctx.workspace.id, pipeline_id: pipelineId, stage_id: stageId, board_position: pos, ...i }) as any} returning *`;
    await sql`insert into one_crm.stage_history (workspace_id, deal_id, from_stage_id, to_stage_id, changed_by) values (one.current_workspace_id(), ${d!.id}, null, ${stageId}, ${ctx.principal.id})`;
    await afterDealWrite(ctx, d!, "crm.deal.created");
    await ctx.events.publish("crm.deal.created", { dealId: d!.id, pipelineId, stageId, amountCents: d!.amount_cents == null ? null : Number(d!.amount_cents), currency: d!.currency, ownerId: d!.owner_id });
    if (d!.owner_id && d!.owner_id !== ctx.principal.id) {
      await ctx.notify({ to: [d!.owner_id], kind: "crm.deal_assigned", title: `New deal for you: ${d!.title}`, link: ctx.href("deals", d!.id) });
    }
    return d!;
  });
}

async function assertLinks(sql: Sql, companyId: string | null, contactId: string | null) {
  if (companyId && !(await sql<Row>`select 1 from one_crm.companies where id = ${companyId} and deleted_at is null`).length) throw badRequest("Company not found.");
  if (contactId && !(await sql<Row>`select 1 from one_crm.contacts where id = ${contactId} and deleted_at is null`).length) throw badRequest("Contact not found.");
}

async function afterDealWrite(ctx: ModuleContext, d: Row, action: string, data?: Record<string, unknown>) {
  await ctx.audit.log({ action, targetType: "deal", targetId: d.id, data });
  await ctx.search.index({ type: "deal", id: d.id, title: d.title, body: d.status, url: ctx.href("deals", d.id), permission: P.viewAll, updatedAt: iso(d.updated_at) ?? undefined });
  await ctx.realtime.publish(`crm:pipeline:${d.pipeline_id}`, { dealId: d.id });
}

/** Blank a deal row's joined contact/company fields when the viewer may not see those records (W2 checker H2). */
function hideUnseenLinks(ctx: ModuleContext, d: Row) {
  if (d.primary_contact_id && !canSee(ctx, d.contact_owner_id)) Object.assign(d, { primary_contact_id: null, first_name: null, last_name: null, contact_email: null, contact_consent_basis: null, contact_email_opt_out_at: null });
  if (d.company_id && !canSee(ctx, d.company_owner_id)) Object.assign(d, { company_id: null, company_name: null });
}

export async function getDeal(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  return ctx.db.tx(async (sql) => {
    const [d] = await sql<Row>`select d.*, co.name as company_name, co.owner_id as company_owner_id, c.owner_id as contact_owner_id, c.first_name, c.last_name, c.email as contact_email, c.consent_basis as contact_consent_basis, c.email_opt_out_at as contact_email_opt_out_at, p.name as pipeline_name
      from one_crm.deals d join one_crm.pipelines p on p.id = d.pipeline_id left join one_crm.companies co on co.id = d.company_id left join one_crm.contacts c on c.id = d.primary_contact_id
      where d.id = ${id} and d.deleted_at is null`;
    if (!d || !canSee(ctx, d.owner_id)) throw notFound("Deal not found.");
    hideUnseenLinks(ctx, d);
    const stages = await sql<Row>`select * from one_crm.stages where pipeline_id = ${d.pipeline_id} order by position`;
    const history = await sql<Row>`select h.*, s.name as to_name from one_crm.stage_history h left join one_crm.stages s on s.id = h.to_stage_id where h.deal_id = ${id} order by h.changed_at`;
    const agreements = await sql<Row>`select id, title, status, sent_at from one_crm.agreements where deal_id = ${id} order by created_at desc`;
    return { deal: d, stages, history, agreements };
  });
}

export async function updateDeal(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  const i = parseDealInput(b, true);
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<Row>`select * from one_crm.deals where id = ${id} and deleted_at is null for update`;
    if (!cur || !canSee(ctx, cur.owner_id)) throw notFound("Deal not found.");
    requireEditOf(ctx, cur.owner_id, { claim: ownerChangeAllowed(ctx, cur.owner_id, i.owner_id as string | null | undefined) });
    await assertLinks(sql, (i.company_id as string | undefined) ?? null, (i.primary_contact_id as string | undefined) ?? null);
    for (const k of Object.keys(i)) if (i[k] === undefined) delete i[k];
    if (Object.keys(i).length === 0) return cur;
    const set = { ...i, updated_at: new Date() };
    const [d] = await sql<Row>`update one_crm.deals set ${sql(set, ...Object.keys(set)) as any} where id = ${id} returning *`;
    await afterDealWrite(ctx, d!, "crm.deal.updated", { changed: Object.keys(i) });
    if (i.owner_id && i.owner_id !== cur.owner_id && i.owner_id !== ctx.principal.id) {
      await ctx.notify({ to: [i.owner_id as string], kind: "crm.deal_assigned", title: `Deal assigned to you: ${d!.title}`, link: ctx.href("deals", id) });
    }
    return d!;
  });
}

/** Move a deal to a stage (board drag, API, automation). `toIndex` positions it in the column. */
export async function moveDealTo(ctx: ModuleContext, id: string, b: Record<string, unknown>, sqlIn?: Sql) {
  uuid(id, "id");
  const toStageId = uuid(b.stageId, "stageId");
  const toIndex = optInt(b.toIndex, "toIndex", 0, 100000);
  const run = async (sql: Sql) => {
    const [cur] = await sql<Row>`select * from one_crm.deals where id = ${id} and deleted_at is null for update`;
    if (!cur || !canSee(ctx, cur.owner_id)) throw notFound("Deal not found.");
    requireEditOf(ctx, cur.owner_id);
    const stages = (await sql<Row>`select * from one_crm.stages where pipeline_id = ${cur.pipeline_id} order by position`).map(toStage);
    let moved = toDeal(cur);
    let events: DomainEvent[] = [];
    if (toStageId !== cur.stage_id) {
      const r = moveDeal({ deal: moved, toStageId, stages, actorId: ctx.principal.id, now: new Date(), lostReason: optStr(b.lostReason, 500) });
      if (!r.ok) {
        const msg = { lost_reason_required: "Tell us why it was lost.", stage_not_found: "Stage not found.", stage_in_other_pipeline: "That stage is in another pipeline.", same_stage: "Already there.", pipeline_has_no_open_stage: "No open stage.", pipeline_invalid: "Pipeline is not valid." }[r.error];
        throw badRequest(msg);
      }
      moved = r.value.deal; events = r.value.events;
      await sql`insert into one_crm.stage_history (workspace_id, deal_id, from_stage_id, to_stage_id, changed_by) values (one.current_workspace_id(), ${id}, ${r.value.history.fromStageId}, ${toStageId}, ${ctx.principal.id})`;
    }
    // position inside the target column
    const col = await sql<Row>`select id, board_position from one_crm.deals where stage_id = ${toStageId} and id <> ${id} and deleted_at is null order by board_position`;
    const idx = toIndex === null ? col.length : Math.min(toIndex, col.length);
    const before = idx > 0 ? Number(col[idx - 1]!.board_position) : null;
    const after = idx < col.length ? Number(col[idx]!.board_position) : null;
    let pos: number;
    if (before !== null && after !== null && after - before < 1e-6) {
      // gap exhausted: renumber the column, leaving slot idx free
      for (const [k, c] of col.entries()) await sql`update one_crm.deals set board_position = ${(k + (k >= idx ? 2 : 1)) * 1024} where id = ${c.id}`;
      pos = (idx + 1) * 1024;
    } else pos = positionBetween(before, after);
    const [d] = await sql<Row>`update one_crm.deals set stage_id = ${moved.stageId}, status = ${moved.status}, stage_entered_at = ${moved.stageEnteredAt}, closed_at = ${moved.closedAt},
      lost_reason = ${moved.lostReason}, board_position = ${pos}, updated_at = now() where id = ${id} returning *`;
    if (events.length) {
      const toName = stages.find((s) => s.id === toStageId)?.name ?? "";
      await sql`insert into one_crm.activities (workspace_id, type, subject, deal_id, contact_id, company_id, meta) values (one.current_workspace_id(), 'stage_change', ${`Moved to ${toName}`}, ${id}, ${d!.primary_contact_id}, ${d!.company_id}, ${sql.json({ from: cur.stage_id, to: toStageId, lostReason: moved.lostReason }) as any})`;
      await afterDealWrite(ctx, d!, "crm.deal.stage_changed", { from: cur.stage_id, to: toStageId });
      for (const e of events) {
        if (e.type === "crm.deal.stage_changed") await ctx.events.publish(e.type, { ...e.payload, toStageName: toName, primaryContactId: d!.primary_contact_id });
        else if (e.type === "crm.deal.won") {
          // W2: Operations invoices the person when there is no company, so the event names them (id, name, email).
          const [pc] = d!.primary_contact_id ? await sql<Row>`select id, first_name, last_name, email, phone from one_crm.contacts where id = ${d!.primary_contact_id} and deleted_at is null` : [];
          const [co] = d!.company_id ? await sql<Row>`select name from one_crm.companies where id = ${d!.company_id} and deleted_at is null` : [];
          await ctx.events.publish(e.type, {
            ...e.payload, title: e.payload.title ?? d!.title, companyName: co?.name ?? null,
            primaryContact: pc ? { id: pc.id, name: contactName(pc), email: pc.email ?? null, phone: pc.phone ?? null } : null,
          });
        }
        else await ctx.events.publish(e.type, e.payload);
      }
    } else {
      await ctx.realtime.publish(`crm:pipeline:${d!.pipeline_id}`, { dealId: id });
    }
    return d!;
  };
  return sqlIn ? run(sqlIn) : ctx.db.tx(run);
}

export async function deleteDeal(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.del);
  return ctx.db.tx(async (sql) => {
    const [d] = await sql<Row>`update one_crm.deals set deleted_at = now() where id = ${id} and deleted_at is null returning id, pipeline_id`;
    if (!d) throw notFound("Deal not found.");
    await ctx.audit.log({ action: "crm.deal.deleted", targetType: "deal", targetId: id });
    await ctx.search.remove("deal", id);
    await ctx.realtime.publish(`crm:pipeline:${d.pipeline_id}`, { dealId: id });
    return { ok: true };
  });
}

// ── Pipeline admin ──────────────────────────────────────────────────────────────────────────────

/** Create or replace a pipeline's stages. Stages with deals can be renamed/reordered but not removed. */
export async function savePipeline(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.pipelines);
  const name = str(b.name, "Name", 100);
  const rawStages = Array.isArray(b.stages) ? (b.stages as Record<string, unknown>[]) : [];
  const stages = rawStages.map((s, i) => ({
    id: optUuid(s.id, "stage id"), name: str(s.name, "Stage name", 80), position: i,
    probability: optInt(s.probability, "probability", 0, 100) ?? 0, kind: oneOf(s.kind, ["open", "won", "lost"] as const, "kind", "open"),
    rotDays: optInt(s.rotDays, "rotDays", 1, 3650),
  }));
  const v = validatePipeline(stages.map((s) => ({ ...s, id: s.id ?? `new-${s.position}`, pipelineId: "x" })));
  if (!v.ok) {
    const msg = { no_stages: "Add stages.", need_open_stage: "Add at least one open stage.", need_one_won: "Keep exactly one Won stage.", need_one_lost: "Keep exactly one Lost stage.", duplicate_position: "Stage order is broken.", bad_probability: "Probability is 0-100." }[v.error];
    throw badRequest(msg);
  }
  return ctx.db.tx(async (sql) => {
    let pid = optUuid(b.id, "id");
    if (pid) {
      const [p] = await sql<Row>`update one_crm.pipelines set name = ${name} where id = ${pid} and archived_at is null returning id`;
      if (!p) throw notFound("Pipeline not found.");
    } else {
      const [p] = await sql<Row>`insert into one_crm.pipelines (workspace_id, name, position) values (one.current_workspace_id(), ${name}, (select coalesce(max(position),0)+1 from one_crm.pipelines)) returning id`;
      pid = p!.id;
    }
    const existing = await sql<Row>`select id from one_crm.stages where pipeline_id = ${pid}`;
    const keep = new Set(stages.map((s) => s.id).filter(Boolean));
    for (const e of existing) {
      if (keep.has(e.id)) continue;
      const [used] = await sql<Row>`select count(*)::int as n from one_crm.deals where stage_id = ${e.id}`;
      if (used!.n > 0) throw badRequest("A stage you removed still has deals. Move them first.");
      await sql`delete from one_crm.stages where id = ${e.id}`;
    }
    for (const s of stages) {
      if (s.id && existing.some((e) => e.id === s.id)) {
        await sql`update one_crm.stages set name = ${s.name}, position = ${s.position}, probability = ${s.probability}, kind = ${s.kind}, rot_days = ${s.rotDays} where id = ${s.id}`;
      } else {
        await sql`insert into one_crm.stages (workspace_id, pipeline_id, name, position, probability, kind, rot_days) values (one.current_workspace_id(), ${pid}, ${s.name}, ${s.position}, ${s.probability}, ${s.kind}, ${s.rotDays})`;
      }
    }
    await ctx.audit.log({ action: "crm.pipeline.saved", targetType: "pipeline", targetId: pid! });
    return { id: pid };
  });
}

// ── Activities & tasks ──────────────────────────────────────────────────────────────────────────

export const ACTIVITY_TYPES = ["note", "call", "meeting", "task"] as const;

export async function logActivity(ctx: ModuleContext, b: Record<string, unknown>, sqlIn?: Sql) {
  ctx.requirePermission(P.edit);
  const type = oneOf(b.type, ACTIVITY_TYPES, "type", "note");
  const subject = optStr(b.subject, 300);
  const body = optStr(b.body, 20000);
  if (!subject && !body) throw badRequest("Write something.");
  const dealId = optUuid(b.dealId, "dealId"), contactId = optUuid(b.contactId, "contactId");
  let companyId = optUuid(b.companyId, "companyId");
  const dueAt = b.dueAt ? new Date(String(b.dueAt)) : null;
  if (dueAt && Number.isNaN(dueAt.getTime())) throw badRequest("Due date is not valid.");
  if (type === "task" && !subject) throw badRequest("Give the task a title.");
  const assignee = type === "task" ? (optUuid(b.assigneeId, "assigneeId") ?? ctx.principal.id) : null;
  const idem = optStr(b.idempotencyKey, 200);
  const run = async (sql: Sql) => {
    if (dealId) {
      const [d] = await sql<Row>`select owner_id, company_id, primary_contact_id from one_crm.deals where id = ${dealId} and deleted_at is null`;
      if (!d || !canSee(ctx, d.owner_id)) throw notFound("Deal not found.");
      requireEditOf(ctx, d.owner_id); // W2 checker M3: notes/tasks need edit rights on the record
      companyId = companyId ?? d.company_id;
    }
    if (contactId) {
      const [c] = await sql<Row>`select owner_id, company_id from one_crm.contacts where id = ${contactId} and deleted_at is null`;
      if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
      if (!dealId) requireEditOf(ctx, c.owner_id);
      companyId = companyId ?? c.company_id;
    }
    if (companyId && !dealId && !contactId) {
      const [co] = await sql<Row>`select owner_id from one_crm.companies where id = ${companyId} and deleted_at is null`;
      if (!co || !canSee(ctx, co.owner_id)) throw notFound("Company not found.");
      requireEditOf(ctx, co.owner_id);
    }
    const [a] = await sql<Row>`insert into one_crm.activities (workspace_id, type, subject, body, deal_id, contact_id, company_id, assignee_id, due_at, idempotency_key, meta)
      values (one.current_workspace_id(), ${type}, ${subject}, ${body}, ${dealId}, ${contactId}, ${companyId}, ${assignee}, ${dueAt}, ${idem}, ${b.meta ? (sql.json(userMeta(b.meta)) as any) : null})
      on conflict (workspace_id, idempotency_key) where idempotency_key is not null do nothing returning *`;
    if (!a) return (await sql<Row>`select * from one_crm.activities where idempotency_key = ${idem}`)[0]!;
    if (contactId) await sql`update one_crm.contacts set last_activity_at = now() where id = ${contactId}`;
    await ctx.audit.log({ action: `crm.activity.logged`, targetType: "activity", targetId: a.id, data: { type } });
    await ctx.realtime.publish("crm:records", { type: "activity", id: a.id, dealId, contactId });
    await ctx.events.publish("crm.activity.logged", { activityId: a.id, type, contactId, dealId });
    if (type === "task" && assignee && assignee !== ctx.principal.id) {
      await ctx.notify({ to: [assignee], kind: "crm.task_assigned", title: `New task: ${subject}`, link: ctx.href("tasks") });
    }
    return a;
  };
  return sqlIn ? run(sqlIn) : ctx.db.tx(run);
}

export async function listTasks(ctx: ModuleContext, opts: { mine?: boolean; includeDone?: boolean } = {}) {
  const scope = viewScope(ctx);
  const who = opts.mine || scope ? ctx.principal.id : null;
  return ctx.db.tx(async (sql) => (await sql<Row>`select a.*, d.title as deal_title, d.owner_id as deal_owner_id, c.owner_id as contact_owner_id, c.first_name, c.last_name, c.email as contact_email
    from one_crm.activities a left join one_crm.deals d on d.id = a.deal_id left join one_crm.contacts c on c.id = a.contact_id
    where a.type = 'task' and a.deleted_at is null ${opts.includeDone ? sql`` : sql`and a.completed_at is null`}
      ${who ? sql`and a.assignee_id = ${who}` : sql``}
    order by a.completed_at nulls first, a.due_at nulls last, a.created_at limit 500`).map((t) => {
      // A task can be assigned to someone who may not see its record (W2 checker M4): show the task, not the record.
      if (t.contact_id && !canSee(ctx, t.contact_owner_id)) Object.assign(t, { contact_id: null, first_name: null, last_name: null, contact_email: null });
      if (t.deal_id && !canSee(ctx, t.deal_owner_id)) Object.assign(t, { deal_id: null, deal_title: null });
      return t;
    }));
}

export async function completeTask(ctx: ModuleContext, id: string, done: boolean) {
  uuid(id, "id");
  ctx.requirePermission(P.edit);
  return ctx.db.tx(async (sql) => {
    const [t] = await sql<Row>`select * from one_crm.activities where id = ${id} and type = 'task' and deleted_at is null`;
    if (!t) throw notFound("Task not found.");
    if (t.assignee_id !== ctx.principal.id && !ctx.can(P.editAll)) throw new HttpError(403, "This task belongs to someone else.");
    const [u] = await sql<Row>`update one_crm.activities set completed_at = ${done ? new Date() : null} where id = ${id} returning *`;
    await ctx.audit.log({ action: done ? "crm.task.completed" : "crm.task.reopened", targetType: "activity", targetId: id });
    await ctx.realtime.publish("crm:records", { type: "activity", id });
    return u!;
  });
}

/** Cron: notify assignees of tasks that just became due (once per task). */
export async function remindTasks(ctx: ModuleContext) {
  const sys = await ctx.elevate("task reminders");
  await sys.db.tx(async (sql) => {
    const due = await sql<Row>`update one_crm.activities set reminded_at = now()
      where type = 'task' and completed_at is null and deleted_at is null and reminded_at is null and due_at is not null and due_at <= now() and assignee_id is not null
      returning id, subject, assignee_id`;
    // One notification per person per tick: several tasks falling due together read as one line, not a burst.
    const byAssignee = new Map<string, { id: string; subject: string }[]>();
    for (const t of due) byAssignee.set(t.assignee_id, [...(byAssignee.get(t.assignee_id) ?? []), { id: String(t.id), subject: String(t.subject ?? "Follow up") }]);
    for (const [to, ts] of byAssignee) {
      // One task: open it, highlighted in Tasks (same target as Home's "Open task", W4-2 m1).
      const link = ts.length === 1 ? `${sys.href("tasks")}?task=${encodeURIComponent(ts[0]!.id)}#task-${ts[0]!.id}` : sys.href("tasks");
      await sys.notify({ to: [to], kind: "crm.task_due", groupKey: "crm:tasks", title: taskDueTitle(ts.map((t) => t.subject)), link });
    }
  });
}

/** "Task due: Call Ava Chen" / "3 tasks due: Call Ava Chen, Check in with Liam Okafor and 1 more" */
export function taskDueTitle(subjects: string[]): string {
  if (subjects.length <= 1) return `Task due: ${subjects[0] ?? "Follow up"}`;
  const shown = subjects.slice(0, 2).join(", ");
  return `${subjects.length} tasks due: ${shown}${subjects.length > 2 ? ` and ${subjects.length - 2} more` : ""}`;
}

/** Meta from a person or agent: the keys that mark synced meetings and emails (record, group, imported) are One's own. */
function userMeta(m: unknown): Record<string, unknown> {
  if (!m || typeof m !== "object" || Array.isArray(m)) return {};
  const { record: _r, group: _g, imported: _i, ...rest } = m as Record<string, unknown>;
  return rest;
}
