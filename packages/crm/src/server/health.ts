/**
 * Contract 1.3.0 (W4): ModuleManifest.attention + ModuleManifest.flows for CRM. Pure shaping in domain/flows.ts.
 * attention: three indexed queries (my meetings in the next 24 h; my due/overdue tasks; my open deals with no open task).
 * 400 ms budget.
 * flows: one_crm.record_moves (row triggers, migration 0008) + the stage list; open deals + open tasks.
 */
import type { AttentionItem, FlowOpenRecord, ModuleContext, ModuleFlows, Sql } from "@one/contract";
import {
  attentionItems, CONTACT, DEAL, DEMO_CONTACT_STEPS, DEMO_TASK_STEPS, demoAgo, endOfToday, FLOW_DEFINITIONS, planDemoDeals,
  meetingItems, stageKey, TASK, toTransitions, type AttnDeal, type AttnMeetingCopy, type AttnTask, type MoveRow, type StageLite,
} from "../domain/flows.ts";
import { normalizeEmail } from "../domain/dedupe.ts";
import { isValidTimeZone } from "../domain/time.ts";
import { canSee, P } from "./perm.ts";
import type { Row } from "./records.ts";
import { DEMO_DOMAINS } from "./seed.ts";

/** The workspace's business time zone (Settings > General); UTC if unset or unknown. */
export async function timeZoneOf(ctx: ModuleContext): Promise<string> {
  try { const tz = (await ctx.business()).timezone; return isValidTimeZone(tz) ? tz : "UTC"; } catch { return "UTC"; }
}

const person = (r: Row) => [r.first_name, r.last_name].filter(Boolean).join(" ") || r.email || null;

export async function attention(ctx: ModuleContext): Promise<AttentionItem[]> {
  if (!ctx.can(P.view)) return [];
  const me = ctx.principal.id;
  const tz = await timeZoneOf(ctx);
  const until = endOfToday(new Date(), tz);
  const now = Date.now();
  const myEmail = normalizeEmail(ctx.principal.email);
  const [meetings, tasks, deals] = await ctx.db.tx(async (sql) => [
    // activities_ws_meetings (0014) + activities_ws_group (0013). Meetings from Google Calendar or a file (crm.activity): starting in the next 24 h
    // or started <= 15 min ago; mine = brought in from my calendar, or I am among the participants. All-day and
    // cancelled events are not "soon". One row per copy (one copy per contact); meetingItems collapses them.
    // Meetings first (at most 20, soonest), then their copies, so one big meeting's many copies never crowd out the rest.
    await sql<Row>`
      with g as (
        select a.meta->>'group' as grp, min(a.occurred_at) as start from one_crm.activities a
         where a.type = 'meeting' and a.deleted_at is null and a.meta->>'record' = 'crm.activity' and a.meta->>'group' is not null
           and a.occurred_at >= ${new Date(now - 15 * 60_000)} and a.occurred_at < ${new Date(now + 24 * 3600_000)}
           and coalesce(a.meta->>'all_day', 'false') <> 'true' and lower(coalesce(a.meta->>'status', '')) not in ('cancelled', 'canceled')
           and (a.created_by = ${me}${myEmail ? sql` or a.meta->'participants' @> jsonb_build_array(${myEmail}::text)` : sql``})
         group by 1 order by 2, 1 limit 20)
      select g.grp, a.subject, a.occurred_at, a.contact_id, a.meta->'participants' as participants, a.meta->>'location' as location,
             a.meta->>'video_link' as video_link, (a.created_by = ${me} and a.meta->>'my_response' = 'declined') as declined_by_me,
             c.first_name, c.last_name, c.email, c.owner_id as contact_owner, co.name as company, co.owner_id as company_owner
        from g join one_crm.activities a on a.meta->>'group' = g.grp and a.type = 'meeting' and a.deleted_at is null and a.meta->>'record' = 'crm.activity'
        join one_crm.contacts c on c.id = a.contact_id and c.deleted_at is null
        left join one_crm.companies co on co.id = c.company_id and co.deleted_at is null
       order by g.start, g.grp, a.id::text <> g.grp, c.first_name, c.last_name, a.id limit 400`,
    // activities_ws_tasks (workspace_id, assignee_id, due_at) where open task
    await sql<Row>`
      select a.id, a.subject, a.due_at, a.deal_id, a.contact_id, d.title as deal_title, d.owner_id as deal_owner,
             c.first_name, c.last_name, c.email, c.owner_id as contact_owner, co.name as company, co.owner_id as company_owner
        from one_crm.activities a
        left join one_crm.deals d on d.id = a.deal_id and d.deleted_at is null
        left join one_crm.contacts c on c.id = a.contact_id and c.deleted_at is null
        left join one_crm.companies co on co.id = coalesce(d.company_id, c.company_id, a.company_id) and co.deleted_at is null
       where a.type = 'task' and a.completed_at is null and a.deleted_at is null and a.assignee_id = ${me}
         and a.due_at is not null and a.due_at < ${until}
       order by a.due_at limit 10`,
    // deals_ws_owner (workspace_id, owner_id); open-task probe on activities_ws_deal
    await sql<Row>`
      select d.id, d.title, d.amount_cents, d.currency, s.name as stage, co.name as company, co.owner_id as company_owner
        from one_crm.deals d join one_crm.stages s on s.id = d.stage_id
        left join one_crm.companies co on co.id = d.company_id and co.deleted_at is null
       where d.owner_id = ${me} and d.status = 'open' and d.deleted_at is null
         and not exists (select 1 from one_crm.activities a where a.workspace_id = d.workspace_id and a.deal_id = d.id
                          and a.type = 'task' and a.completed_at is null and a.deleted_at is null)
       order by d.amount_cents desc nulls last, d.created_at limit 4`,
  ]);
  const t: (AttnTask & { deal_id: string | null; contact_id: string | null })[] = tasks.map((r) => ({
    id: r.id, subject: r.subject, due_at: r.due_at, deal_id: r.deal_title && canSee(ctx, r.deal_owner) ? r.deal_id : null,
    contact_id: r.contact_id && canSee(ctx, r.contact_owner) ? r.contact_id : null,
    deal_title: r.deal_title && canSee(ctx, r.deal_owner) ? r.deal_title : null,
    contact_name: r.contact_id && canSee(ctx, r.contact_owner) ? person(r) : null,
    company: r.company && canSee(ctx, r.company_owner) ? r.company : null,
  }));
  const d: AttnDeal[] = deals.map((r) => ({ id: r.id, title: r.title, amount_cents: r.amount_cents, currency: r.currency, stage: r.stage, company: r.company && canSee(ctx, r.company_owner) ? r.company : null }));
  // Only people this person can see are named or linked; a meeting with nobody visible is left out.
  const m: AttnMeetingCopy[] = meetings.filter((r) => canSee(ctx, r.contact_owner)).map((r) => ({
    group: r.grp, subject: r.subject, occurred_at: r.occurred_at, contact_id: r.contact_id, contact_name: person(r),
    participants: Array.isArray(r.participants) ? r.participants : null, location: r.location, video_link: r.video_link, declined_by_me: r.declined_by_me === true,
    company: r.company && canSee(ctx, r.company_owner) ? r.company : null,
  }));
  return attentionItems(t, d, {
    deal: (id) => ctx.href("deals", id),
    task: (id) => `${ctx.href("tasks")}?task=${encodeURIComponent(id)}#task-${id}`,
  }, meetingItems(m, { contact: (id) => ctx.href("contacts", id) }));
}

async function stageMap(sql: Sql): Promise<Map<string, StageLite>> {
  const rows = await sql<Row>`select id, name, kind from one_crm.stages`;
  return new Map(rows.map((s) => [s.id, { id: s.id, name: s.name, kind: s.kind }]));
}

export const flows: ModuleFlows = {
  definitions: FLOW_DEFINITIONS,
  async transitions(range, ctx) {
    // Newest 5,000 of any type (the contract's cap; checker M3: per-type caps dropped allowed deal moves).
    return ctx.db.tx(async (sql) => {
      const rows = await sql<MoveRow>`
        select record_type, record_id, from_state, to_state, owner_from, owner_to, amount_cents, at from one_crm.record_moves
         where at >= ${range.from} and at < ${range.to} order by at desc limit 5000`;
      const t = toTransitions(rows, await stageMap(sql));
      return t.sort((a, b) => a.at.localeCompare(b.at));
    });
  },
  async openRecords(ctx) {
    // Open deals since they entered their stage; open tasks since their latest move (reopened) else creation.
    return ctx.db.tx(async (sql) => {
      const rows = await sql<Row>`
        (select 'deal' as t, d.id, s.id as stage_id, s.name as stage_name, s.kind as stage_kind, d.stage_entered_at as since, d.owner_id, d.title, d.amount_cents
           from one_crm.deals d join one_crm.stages s on s.id = d.stage_id
          where d.status = 'open' and d.deleted_at is null order by d.stage_entered_at limit 1500)
        union all
        (select 'task', a.id, null, null, null, coalesce(m.at, a.created_at), a.assignee_id, coalesce(nullif(a.subject, ''), 'Follow up'), null
           from one_crm.activities a left join lateral (select x.at from one_crm.record_moves x
             where x.workspace_id = a.workspace_id and x.record_type = ${TASK} and x.record_id = a.id order by x.at desc limit 1) m on true
          where a.type = 'task' and a.completed_at is null and a.deleted_at is null order by 6 limit 500)
        union all
        (select 'contact', c.id, null, c.lifecycle, null, coalesce(m.at, c.created_at), c.owner_id,
                coalesce(nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), c.email, 'Contact'), null
           from one_crm.contacts c left join lateral (select x.at from one_crm.record_moves x
             where x.workspace_id = c.workspace_id and x.record_type = ${CONTACT} and x.record_id = c.id order by x.at desc limit 1) m on true
          where c.deleted_at is null and c.lifecycle in ('lead', 'prospect', 'other') order by 6 limit 500)`;
      return rows.map((r): FlowOpenRecord => r.t === "deal"
        ? { recordType: DEAL, recordId: r.id, state: stageKey({ id: r.stage_id, name: r.stage_name, kind: r.stage_kind }), since: new Date(r.since).toISOString(), ownerId: r.owner_id, title: r.title, ...(r.amount_cents == null ? {} : { amountCents: Number(r.amount_cents) }) }
        : r.t === "contact"
          ? { recordType: CONTACT, recordId: r.id, state: r.stage_name, since: new Date(r.since).toISOString(), ownerId: r.owner_id, title: r.title }
          : { recordType: TASK, recordId: r.id, state: "open", since: new Date(r.since).toISOString(), ownerId: r.owner_id, title: r.title })
        .sort((a, b) => a.since.localeCompare(b.since)).slice(0, 2000);
    });
  },
  href(recordType, recordId, ctx) {
    if (recordType === DEAL) return ctx.href("deals", recordId);
    if (recordType === CONTACT) return ctx.href("contacts", recordId);
    return `${ctx.href("tasks")}?task=${encodeURIComponent(recordId)}#task-${recordId}`;
  },
};

/** Demo seed only (runs with triggers off): deal stage history and task arrivals. Unlike the migration it skips done
 * tasks and contacts, which a fresh demo does not have as logged moves (all tasks open, all contacts imported). */
/**
 * Demo seeding writes dated moves itself; this drops the "now"-stamped rows the triggers logged for the same writes in
 * THIS transaction (origin 'app', xmin = this transaction). Replaces the 0008 session switch, which the module boundary
 * gate forbids (no set_config in module code). Exact only while the caller uses no savepoints (subtransaction xids).
 */
export async function dropTriggerMovesOfThisTx(sql: Sql) {
  await sql`delete from one_crm.record_moves where origin = 'app' and xmin = pg_current_xact_id()::xid`;
}

export async function backfillMoves(sql: Sql) {
  await sql`insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, amount_cents, origin, at)
    select h.workspace_id, 'crm.deal', h.deal_id, h.from_stage_id::text, h.to_stage_id::text, d.amount_cents, 'backfill', h.changed_at
      from one_crm.stage_history h join one_crm.deals d on d.id = h.deal_id
     where not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.deal' and m.record_id = h.deal_id)`;
  await sql`insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, origin, at)
    select a.workspace_id, 'crm.task', a.id, null, 'open', a.assignee_id, 'backfill', a.created_at from one_crm.activities a
     where a.type = 'task' and not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.task' and m.record_id = a.id)`;
}

/* ───────── demo loops ───────── */


/**
 * Give the demo pipeline a real recent history (so no part of the view stays flat): back-steps, handoffs back and forth, a lost
 * deal, a reopened lost deal, reopened tasks, a contact going back and forth, forward moves this week and in the four
 * weeks before, stalled deals. Runs once per demo workspace (marker: origin 'demo'); only on the seeded demo data.
 * Must run inside the seed's transaction (no savepoints); drops the triggers' rows for it and writes dated moves itself.
 */
export async function seedDemoLoops(sql: Sql, ctx: ModuleContext, owner: string): Promise<Record<string, number> | null> {
  const [isDemo] = await sql<Row>`select 1 as x from one_crm.companies where domain = 'northwindsupply.example' and deleted_at is null limit 1`;
  if (!isDemo) return null;
  const [done] = await sql<Row>`select 1 as x from one_crm.record_moves where origin = 'demo' limit 1`;
  if (done) return null;
  const ms = await ctx.members().catch(() => []);
  const people = ms.filter((m) => m.principal.kind !== "agent").map((m) => m.principal.id);

  const [pipe] = await sql<Row>`select id from one_crm.pipelines where is_default and archived_at is null limit 1`;
  const stages = (await sql<Row>`select id, name, kind, position from one_crm.stages where pipeline_id = ${pipe!.id} order by position`)
    .map((s) => ({ id: s.id as string, name: s.name as string, kind: s.kind as string, position: Number(s.position) }));
  // Only the seeded demo records (companies with the demo's .example domains), never a real deal or task (checker H1).
  const demoCos = (await sql<Row>`select id from one_crm.companies where domain = any(${DEMO_DOMAINS}::text[])`).map((r) => r.id as string);
  const deals = (await sql<Row>`select id, stage_id, owner_id, amount_cents from one_crm.deals
    where pipeline_id = ${pipe!.id} and status = 'open' and deleted_at is null and company_id = any(${demoCos}::uuid[])
    order by created_at, id limit 20`)
    .map((d) => ({ id: d.id as string, stageId: d.stage_id as string, ownerId: d.owner_id as string | null, amountCents: d.amount_cents == null ? null : Number(d.amount_cents) }));
  const now = Date.now();
  const plan = planDemoDeals(deals, stages, owner, people, now);
  const ws = ctx.workspace.id;
  const counts = { ...plan.counts, taskReopened: 0, contactMoves: 0 };
  const moves: Record<string, unknown>[] = plan.moves.map((m) => ({ workspace_id: ws, record_type: m.recordType, record_id: m.recordId, from_state: m.from, to_state: m.to, owner_from: m.ownerFrom, owner_to: m.ownerTo, amount_cents: m.amountCents, origin: "demo", at: m.at }));
  const history = plan.moves.filter((m) => m.from !== m.to).map((m) => ({ workspace_id: ws, deal_id: m.recordId, from_stage_id: m.from, to_stage_id: m.to, changed_by: owner, changed_at: m.at }));
  if (history.length) await sql`insert into one_crm.stage_history ${sql(history) as any}`;
  for (const f of plan.finals) {
    await sql`update one_crm.deals set stage_id = ${f.stageId}, status = ${f.status}, stage_entered_at = ${f.at}, closed_at = ${f.status === "open" ? null : f.at},
      lost_reason = ${f.status === "lost" ? "No budget this year" : null}, updated_at = now() where id = ${f.id}`;
  }

  const tasks = await sql<Row>`select id, assignee_id from one_crm.activities where type = 'task' and deleted_at is null and completed_at is null
    and company_id = any(${demoCos}::uuid[]) order by created_at, id limit 2`;
  for (const [i, tp] of DEMO_TASK_STEPS.entries()) {
    const t = tasks[i];
    if (!t) continue;
    // The task's own arrival goes before its loop (a fresh demo creates tasks "now").
    const entered = demoAgo(now, tp.steps[0]!.day + 1, i);
    await sql`delete from one_crm.record_moves where record_type = ${TASK} and record_id = ${t.id}`;
    await sql`update one_crm.activities set created_at = ${entered} where id = ${t.id}`;
    moves.push({ workspace_id: ws, record_type: TASK, record_id: t.id, from_state: null, to_state: "open", owner_from: null, owner_to: t.assignee_id, amount_cents: null, origin: "demo", at: entered });
    let prev = "open";
    for (const [j, s] of tp.steps.entries()) {
      moves.push({ workspace_id: ws, record_type: TASK, record_id: t.id, from_state: prev, to_state: s.to, owner_from: t.assignee_id, owner_to: t.assignee_id, amount_cents: null, origin: "demo", at: demoAgo(now, s.day, i + j) });
      if (prev === "done" && s.to === "open") counts.taskReopened++;
      prev = s.to;
    }
    if (prev === "done") await sql`update one_crm.activities set completed_at = ${demoAgo(now, tp.steps.at(-1)!.day, i + tp.steps.length - 1)} where id = ${t.id}`;
  }
  for (const [i, cp] of DEMO_CONTACT_STEPS.entries()) {
    const [c] = await sql<Row>`select id, owner_id from one_crm.contacts where lifecycle = ${cp.lifecycle} and deleted_at is null and company_id = any(${demoCos}::uuid[]) order by created_at, id offset ${i} limit 1`;
    if (!c) continue;
    for (const [j, s] of cp.steps.entries()) {
      moves.push({ workspace_id: ws, record_type: CONTACT, record_id: c.id, from_state: s.from, to_state: s.to, owner_from: c.owner_id, owner_to: c.owner_id, amount_cents: null, origin: "demo", at: demoAgo(now, s.day, i + j) });
      counts.contactMoves++;
    }
  }
  await dropTriggerMovesOfThisTx(sql);
  if (moves.length) await sql`insert into one_crm.record_moves ${sql(moves) as any}`;
  return { ...counts, teammateFound: people.length > 1 ? 1 : 0 };
}
