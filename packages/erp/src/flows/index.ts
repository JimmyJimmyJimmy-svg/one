/**
 * Contract 1.3.0: Home "Needs your attention" (ModuleManifest.attention) and admin Business health
 * (ModuleManifest.flows) for Operations. Moves come from one_erp.record_moves, written by triggers on every status
 * change (migration 0003), so forms, API, agents, payments, voids and imports are all recorded the same way.
 * Each call is ONE SQL statement (every statement costs database round trips).
 */
import type { AttentionItem, FlowDefinition, FlowOpenRecord, FlowTransition, IsoDate, ModuleContext, ModuleFlows, Sql } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { n, today, tx } from "../server/util.ts";
import { dateLabel, money } from "../ui/fmt.ts";
import { APPROVAL_FALLBACK_DAYS } from "../areas/people/lib.ts";

/* ───────── definitions (state keys = what the migration 0003 triggers write) ───────── */

export const FLOW_DEFINITIONS: FlowDefinition[] = [
  {
    recordType: "erp.invoice", label: "Invoice", pluralLabel: "Invoices",
    states: [
      { key: "draft", label: "Draft", kind: "open", staleAfterDays: 7 },
      { key: "issued", label: "Awaiting payment", kind: "open", staleAfterDays: 45 },
      { key: "partly_paid", label: "Partly paid", kind: "open", staleAfterDays: 30 },
      { key: "paid", label: "Paid", kind: "done" },
      { key: "void", label: "Voided", kind: "lost" },
    ],
  },
  {
    recordType: "erp.expense", label: "Expense or bill", pluralLabel: "Expenses and bills",
    states: [
      { key: "draft", label: "Draft", kind: "open", staleAfterDays: 14 },
      { key: "submitted", label: "Waiting for approval", kind: "open", staleAfterDays: 3 },
      { key: "to_pay", label: "Unpaid", kind: "open", staleAfterDays: 45 },
      { key: "paid", label: "Paid", kind: "done" },
      { key: "rejected", label: "Sent back", kind: "lost" },
      { key: "void", label: "Voided", kind: "lost" },
    ],
  },
  {
    recordType: "erp.timeoff", label: "Time-off request", pluralLabel: "Time-off requests",
    states: [
      { key: "pending", label: "Waiting for approval", kind: "open", staleAfterDays: 3 },
      { key: "approved", label: "Approved", kind: "done" },
      { key: "rejected", label: "Declined", kind: "lost" },
      { key: "cancelled", label: "Cancelled", kind: "lost" },
    ],
  },
  {
    recordType: "erp.timesheet", label: "Timesheet", pluralLabel: "Timesheets",
    states: [
      { key: "draft", label: "Being filled in", kind: "open", staleAfterDays: 10 },
      { key: "submitted", label: "Waiting for approval", kind: "open", staleAfterDays: 3 },
      { key: "rejected", label: "Sent back", kind: "open", staleAfterDays: 5 },
      { key: "approved", label: "Approved", kind: "done" },
    ],
  },
];

const iso = (v: unknown): IsoDate => new Date(v as string).toISOString();
const idOrNull = (v: unknown) => (v ? String(v) : null);

export function flowHref(recordType: string, recordId: string, ctx: ModuleContext): string {
  switch (recordType) {
    case "erp.invoice": return ctx.href("invoices", recordId);
    case "erp.expense": return ctx.href("expenses", recordId);
    case "erp.timeoff": return `${ctx.href("people", "time-off")}?view=approve`;
    case "erp.timesheet": return `${ctx.href("people", "timesheets")}?view=approve`;
    default: return ctx.href();
  }
}

/** Moves with at in [from, to), newest 5,000 kept, returned oldest first. */
export async function readTransitions(sql: Sql, ws: string, range: { from: IsoDate; to: IsoDate }): Promise<FlowTransition[]> {
  const rows = await sql`select record_type, record_id, from_state, to_state, at, owner_from, owner_to, amount from one_erp.record_moves
    where workspace_id = ${ws} and at >= ${range.from} and at < ${range.to} order by at desc, id desc limit 5000`;
  return rows.reverse().map((r) => ({
    recordType: String(r.record_type), recordId: String(r.record_id), from: r.from_state === null ? null : String(r.from_state), to: String(r.to_state),
    at: iso(r.at), ownerFrom: idOrNull(r.owner_from), ownerTo: idOrNull(r.owner_to), amountCents: r.amount === null || r.from_state === null || r.to_state === "draft" ? null : n(r.amount),
  }));
}

/**
 * Records in an open state, oldest `since` first, at most 2,000. `since` = their latest move; records older than the
 * moves log (migration 0003) fall back to the row's own timestamps.
 */
export async function readOpenRecords(sql: Sql, ws: string): Promise<FlowOpenRecord[]> {
  const last = (type: string, alias: string) =>
    sql`(select max(m.at) from one_erp.record_moves m where m.workspace_id = ${ws} and m.record_type = ${type} and m.record_id = ${sql(alias)}.id and m.from_state is distinct from m.to_state)`;
  const rows = await sql`
    select * from (
      select 'erp.invoice' as record_type, i.id, one_erp.invoice_state(i.status) as state,
        coalesce(${last("erp.invoice", "i")}, case when i.status = 'draft' then i.created_at else coalesce(i.sent_at, i.issue_date::timestamptz) end) as since,
        i.created_by as owner_id,
        coalesce(i.number, 'Draft invoice') || coalesce(' · ' || p.name, '') as title, case when i.status = 'draft' then null else i.base_due end as amount
      from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id
      where i.workspace_id = ${ws} and i.kind = 'invoice' and i.status in ('draft','issued','partially_paid')
      union all
      select 'erp.expense', e.id, one_erp.expense_state(e.status),
        coalesce(${last("erp.expense", "e")}, e.day::timestamptz), coalesce(e.submitted_by, e.created_by),
        coalesce(e.number, 'Draft expense') || coalesce(' · ' || p.name, nullif(' · ' || e.description, ' · '), ''), case when e.status = 'draft' then null else e.base_due end
      from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
      where e.workspace_id = ${ws} and e.status in ('draft','submitted','approved','posted')
      union all
      select 'erp.timeoff', r.id, r.status, coalesce(${last("erp.timeoff", "r")}, r.created_at), one_erp.manager_principal(r.person_id),
        pe.name || ' · ' || (r.days::float8)::text || case when r.days = 1 then ' day off from ' else ' days off from ' end || to_char(r.start_date, 'Mon FMDD'), null
      from one_erp.timeoff_requests r join one_erp.people pe on pe.id = r.person_id
      where r.workspace_id = ${ws} and r.status = 'pending'
      union all
      select 'erp.timesheet', t.id, t.status,
        coalesce(${last("erp.timesheet", "t")}, case t.status when 'submitted' then t.submitted_at when 'rejected' then t.decided_at end, t.created_at),
        one_erp.manager_principal(t.person_id), pe.name || ' · week of ' || to_char(t.week_start, 'Mon FMDD'), null
      from one_erp.timesheets t join one_erp.people pe on pe.id = t.person_id
      where t.workspace_id = ${ws} and t.status in ('draft','submitted','rejected')
    ) o order by since asc limit 2000`;
  return rows.map((r) => ({
    recordType: String(r.record_type), recordId: String(r.id), state: String(r.state), since: iso(r.since),
    ownerId: idOrNull(r.owner_id), title: String(r.title), amountCents: r.amount === null ? null : n(r.amount),
  }));
}

export const flows: ModuleFlows = {
  definitions: FLOW_DEFINITIONS,
  transitions: (range, ctx) => tx(ctx, (sql) => readTransitions(sql, ctx.workspace.id, range)),
  openRecords: (ctx) => tx(ctx, (sql) => readOpenRecords(sql, ctx.workspace.id)),
  href: flowHref,
};

/* ───────── Home: needs your attention ───────── */

/**
 * For the current person, up to 10: invoices they raised that are overdue or due today, bills to pay that are due,
 * and approvals waiting for them (expenses, time off, timesheets). Never their own requests. Time off and timesheets go
 * to the person's manager when that manager can sign in; approvers see them when there is no such manager or after
 * APPROVAL_FALLBACK_DAYS of waiting (same rule as the notification and the overview count). One statement.
 */
export async function attention(ctx: ModuleContext): Promise<AttentionItem[]> {
  const me = ctx.principal.id;
  const [t, members] = await Promise.all([today(ctx), ctx.members()]);
  // invoices raised by agents / recurring runs / imports belong to whoever manages invoices
  const humans = members.filter((m) => m.principal.kind === "user").map((m) => m.principal.id);
  const can = {
    inv: ctx.can(PERM.invoiceView), invAll: ctx.can(PERM.invoiceManage), bills: ctx.can(PERM.expenseManage),
    exp: ctx.can(PERM.expenseApprove), to: ctx.can(PERM.timeoffApprove), ts: ctx.can(PERM.timesheetApprove),
  };
  const rows = await tx(ctx, (sql) => sql`
    select * from (
      (select 'invoice' as k, i.id, i.number as a, p.name as b, null::text as c, i.due_date::text as due, null::timestamptz as waiting,
          i.amount_due as amount, i.currency
        from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id
        where ${can.inv} and i.workspace_id = ${ctx.workspace.id} and i.kind = 'invoice' and i.status in ('issued','partially_paid')
          and i.due_date <= ${t} and (i.created_by = ${me} or (${can.invAll} and (i.created_by is null or i.created_by <> all(${humans}::uuid[]))))
        order by i.due_date, i.amount_due desc limit 3)
      union all
      (select 'bill', e.id, e.number, p.name, null, e.due_date::text, null, e.amount_due, e.currency
        from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
        where ${can.bills} and e.workspace_id = ${ctx.workspace.id} and e.status = 'posted' and e.due_date <= ${t}
        order by e.due_date, e.amount_due desc limit 2)
      union all
      (select 'expense', e.id, e.number, p.name, sub.name, null,
          coalesce((select max(m.at) from one_erp.record_moves m where m.workspace_id = e.workspace_id and m.record_type = 'erp.expense' and m.record_id = e.id), e.updated_at),
          e.total, e.currency
        from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
          left join one_erp.people sub on sub.workspace_id = e.workspace_id and sub.principal_id = e.submitted_by
        where ${can.exp} and e.workspace_id = ${ctx.workspace.id} and e.status = 'submitted' and e.submitted_by is distinct from ${me}
        order by e.updated_at limit 2)
      union all
      (select 'timeoff', r.id, pe.name, pol.name, (r.days::float8)::text || '|' || r.end_date::text, r.start_date::text, r.created_at, null, null
        from one_erp.timeoff_requests r join one_erp.people pe on pe.id = r.person_id join one_erp.timeoff_policies pol on pol.id = r.policy_id
          left join one_erp.people mgr on mgr.id = pe.manager_id
        where r.workspace_id = ${ctx.workspace.id} and r.status = 'pending' and pe.principal_id is distinct from ${me}
          and (mgr.principal_id = ${me} or (${can.to} and (mgr.principal_id is null or mgr.principal_id <> all(${humans}::uuid[])
            or r.created_at < now() - make_interval(days => ${APPROVAL_FALLBACK_DAYS}))))
        order by r.created_at limit 2)
      union all
      (select 'timesheet', s.id, pe.name, null, s.week_start::text, null, s.submitted_at, null, null
        from one_erp.timesheets s join one_erp.people pe on pe.id = s.person_id left join one_erp.people mgr on mgr.id = pe.manager_id
        where s.workspace_id = ${ctx.workspace.id} and s.status = 'submitted' and pe.principal_id is distinct from ${me}
          and (mgr.principal_id = ${me} or (${can.ts} and (mgr.principal_id is null or mgr.principal_id <> all(${humans}::uuid[])
            or s.submitted_at < now() - make_interval(days => ${APPROVAL_FALLBACK_DAYS}))))
        order by s.submitted_at limit 1)
    ) x limit 10`);
  const out: AttentionItem[] = [];
  for (const r of rows) {
    const id = String(r.id);
    const amount = r.amount === null ? null : n(r.amount);
    const ccy = r.currency ? String(r.currency) : null;
    const amt = amount !== null && ccy ? money(amount, ccy) : null;
    const party = r.b ? String(r.b) : null;
    switch (r.k) {
      case "invoice":
        out.push({
          id: `invoice:${id}`, kind: "invoice", title: `${r.a ? `Invoice ${String(r.a)}` : "An invoice"}${party ? ` to ${party}` : ""}`,
          detail: amt ? `${amt} due` : null, href: ctx.href("invoices", id), action: { label: "Open invoice" },
          dueAt: String(r.due), dueIsDate: true, amountCents: amount, currency: ccy,
        });
        break;
      case "bill":
        out.push({
          id: `bill:${id}`, kind: "bill", title: `Pay ${party ?? "a supplier"}${r.a ? ` (${r.a})` : ""}`,
          detail: amt ? `${amt} to pay` : null, href: ctx.href("expenses", id), action: { label: "Open bill" },
          dueAt: String(r.due), dueIsDate: true, amountCents: amount, currency: ccy,
        });
        break;
      case "expense":
        out.push({
          id: `expense:${id}`, kind: "approval", title: `Approve ${r.c ? `${String(r.c)}'s expense` : "an expense"}${party ? ` from ${party}` : ""}`,
          detail: amt, href: ctx.href("expenses", id), action: { label: "Review" },
          waitingSince: iso(r.waiting), amountCents: amount, currency: ccy,
        });
        break;
      case "timeoff": {
        const [days, end] = String(r.c).split("|");
        const range = `${dateLabel(String(r.due))}${end && end !== r.due ? ` – ${dateLabel(end)}` : ""}`;
        out.push({
          id: `timeoff:${id}`, kind: "approval", title: `${String(r.a)} asked for ${days} day${days === "1" ? "" : "s"} off`,
          detail: `${range}${r.b ? ` · ${String(r.b)}` : ""}`, href: `${ctx.href("people", "time-off")}?view=approve`, action: { label: "Review" },
          // decide before the time off starts
          dueAt: String(r.due), dueIsDate: true, waitingSince: iso(r.waiting),
        });
        break;
      }
      case "timesheet":
        out.push({
          id: `timesheet:${id}`, kind: "approval", title: `Approve ${String(r.a)}'s timesheet`,
          detail: `Week of ${dateLabel(String(r.c))}`, href: `${ctx.href("people", "timesheets")}?view=approve`, action: { label: "Review" },
          waitingSince: r.waiting ? iso(r.waiting) : null,
        });
        break;
    }
  }
  return out;
}
