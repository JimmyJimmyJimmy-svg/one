/** People area: row mapping + queries shared by pages, ops and reads. All queries are workspace-scoped. */
import type { ModuleContext, Sql } from "@one/contract";
import type { Balance, TimeOffPolicy } from "../../domain/people.ts";
import type { IsoDay } from "../../domain/dates.ts";
import { day, dayOrNull, listWith, n, nOrNull, NotFoundError } from "../../server/util.ts";
import { PERM } from "../../server/permissions.ts";
import { approverIds, askedApprovers, isFormer, policyBalance, type CostRow } from "./lib.ts";

export interface Person {
  id: string;
  principalId: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  jobTitle: string;
  department: string;
  managerId: string | null;
  startDate: IsoDay | null;
  endDate: IsoDay | null;
  employmentType: string;
  payType: "salary" | "hourly" | "none";
  payRate: number;
  payCurrency: string | null;
  payFrequency: "weekly" | "biweekly" | "semimonthly" | "monthly";
  deductions: CostRow[];
  employerCosts: CostRow[];
  hourlyBillRate: number;
  sensitive: { address?: string; bankDetails?: string; emergencyContact?: string; notes?: string };
  archivedAt: string | null;
}

export function toPerson(r: Record<string, unknown>): Person {
  return {
    id: String(r.id),
    principalId: r.principal_id ? String(r.principal_id) : null,
    name: String(r.name),
    email: (r.email as string | null) ?? null,
    phone: (r.phone as string | null) ?? null,
    jobTitle: String(r.job_title ?? ""),
    department: String(r.department ?? ""),
    managerId: r.manager_id ? String(r.manager_id) : null,
    startDate: dayOrNull(r.start_date),
    endDate: dayOrNull(r.end_date),
    employmentType: String(r.employment_type),
    payType: r.pay_type as Person["payType"],
    payRate: n(r.pay_rate),
    payCurrency: (r.pay_currency as string | null) ?? null,
    payFrequency: r.pay_frequency as Person["payFrequency"],
    deductions: (r.deductions as CostRow[] | null) ?? [],
    employerCosts: (r.employer_costs as CostRow[] | null) ?? [],
    hourlyBillRate: n(r.hourly_bill_rate),
    sensitive: (r.sensitive as Person["sensitive"] | null) ?? {},
    archivedAt: r.archived_at ? new Date(r.archived_at as string).toISOString() : null,
  };
}

/** Directory view: what anyone with erp.people.view may see (no pay, no private details). */
export function publicPerson(p: Person, managerName: string | null = null) {
  return {
    id: p.id,
    name: p.name,
    email: p.email,
    phone: p.phone,
    jobTitle: p.jobTitle,
    department: p.department,
    managerId: p.managerId,
    managerName,
    employmentType: p.employmentType,
    startDate: p.startDate,
    endDate: p.endDate,
    linkedMemberId: p.principalId,
    archived: !!p.archivedAt,
  };
}

/** Full record for erp.people.manage holders. */
export function fullPerson(p: Person, managerName: string | null = null) {
  return { ...publicPerson(p, managerName), payType: p.payType, payRateCents: p.payRate, payCurrency: p.payCurrency, payFrequency: p.payFrequency, deductions: p.deductions, employerCosts: p.employerCosts, hourlyBillRateCents: p.hourlyBillRate, sensitive: p.sensitive };
}

export async function getPerson(sql: Sql, ctx: ModuleContext, personId: string): Promise<Person> {
  const [r] = await sql`select * from one_erp.people where workspace_id = ${ctx.workspace.id} and id = ${personId}`;
  if (!r) throw new NotFoundError("Person");
  return toPerson(r);
}

/** The signed-in principal's own person record (linked member), if any. */
export async function myPerson(sql: Sql, ctx: ModuleContext): Promise<Person | null> {
  const [r] = await sql`select * from one_erp.people where workspace_id = ${ctx.workspace.id} and principal_id = ${ctx.principal.id} and archived_at is null`;
  return r ? toPerson(r) : null;
}

export async function listPeople(sql: Sql, ctx: ModuleContext, opts: { status?: "active" | "former" | "all"; q?: string | null; today: IsoDay }): Promise<Person[]> {
  const q = opts.q?.trim();
  const rows = await sql`select * from one_erp.people where workspace_id = ${ctx.workspace.id}
    ${q ? sql`and (name ilike ${"%" + q + "%"} or job_title ilike ${"%" + q + "%"} or department ilike ${"%" + q + "%"})` : sql``}
    order by lower(name) limit 1000`;
  const all = rows.map(toPerson);
  if (opts.status === "all") return all;
  const former = opts.status === "former";
  return all.filter((p) => isFormer(p, opts.today) === former);
}

/**
 * The directory page in ONE statement (was three): the searched list (same SQL search and cap as listPeople), the
 * caller's own record (myPerson's rule), and id/name/login of everyone (manager names, linked members).
 */
export async function directoryData(sql: Sql, ctx: ModuleContext, opts: { status: "active" | "former"; q?: string | null; today: Promise<IsoDay> }) {
  const ws = ctx.workspace.id;
  const q = opts.q?.trim();
  const { rows, extra } = await listWith(sql, sql`select * from one_erp.people where workspace_id = ${ws}
    ${q ? sql`and (name ilike ${"%" + q + "%"} or job_title ilike ${"%" + q + "%"} or department ilike ${"%" + q + "%"})` : sql``}
    order by lower(name) limit 1000`, sql`
    (select to_jsonb(m) from one_erp.people m where m.workspace_id = ${ws} and m.principal_id = ${ctx.principal.id} and m.archived_at is null limit 1) as _me,
    (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'principalId', a.principal_id)), '[]'::jsonb) from one_erp.people a where a.workspace_id = ${ws}) as _all`);
  const today = await opts.today;
  const former = opts.status === "former";
  return {
    people: rows.map(toPerson).filter((p) => isFormer(p, today) === former),
    me: extra._me ? toPerson(extra._me as Record<string, unknown>) : null,
    all: ((extra._all as { id: string; name: string; principalId: string | null }[] | null) ?? []).map((r) => ({ id: String(r.id), name: String(r.name), principalId: r.principalId ? String(r.principalId) : null })),
  };
}

export async function peopleNames(sql: Sql, ctx: ModuleContext): Promise<Map<string, { name: string; principalId: string | null }>> {
  const rows = await sql`select id, name, principal_id from one_erp.people where workspace_id = ${ctx.workspace.id}`;
  return new Map(rows.map((r) => [String(r.id), { name: String(r.name), principalId: r.principal_id ? String(r.principal_id) : null }]));
}

export interface PolicyRow extends TimeOffPolicy {
  isDefault: boolean;
  archived: boolean;
}

export function toPolicy(r: Record<string, unknown>): PolicyRow {
  return {
    id: String(r.id),
    name: String(r.name),
    daysPerYear: n(r.days_per_year),
    carryOverMax: nOrNull(r.carry_over_max),
    allowNegative: Boolean(r.allow_negative),
    isDefault: Boolean(r.is_default),
    archived: r.archived_at != null,
  };
}

export async function listPolicies(sql: Sql, ctx: ModuleContext, includeArchived = false): Promise<PolicyRow[]> {
  const rows = await sql`select * from one_erp.timeoff_policies where workspace_id = ${ctx.workspace.id}
    ${includeArchived ? sql`` : sql`and archived_at is null`} order by is_default desc, lower(name)`;
  return rows.map(toPolicy);
}

export interface TimeOffRow {
  id: string;
  personId: string;
  policyId: string;
  startDate: IsoDay;
  endDate: IsoDay;
  halfDayStart: boolean;
  halfDayEnd: boolean;
  days: number;
  status: "pending" | "approved" | "rejected" | "cancelled";
  note: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string;
  createdBy: string | null;
}

export function toTimeOff(r: Record<string, unknown>): TimeOffRow {
  return {
    id: String(r.id),
    personId: String(r.person_id),
    policyId: String(r.policy_id),
    startDate: day(r.start_date),
    endDate: day(r.end_date),
    halfDayStart: Boolean(r.half_day_start),
    halfDayEnd: Boolean(r.half_day_end),
    days: n(r.days),
    status: r.status as TimeOffRow["status"],
    note: String(r.note ?? ""),
    decidedBy: r.decided_by ? String(r.decided_by) : null,
    decidedAt: r.decided_at ? new Date(r.decided_at as string).toISOString() : null,
    decisionNote: String(r.decision_note ?? ""),
    createdBy: r.created_by ? String(r.created_by) : null,
  };
}

export async function timeOffFor(sql: Sql, ctx: ModuleContext, personId: string): Promise<TimeOffRow[]> {
  const rows = await sql`select * from one_erp.timeoff_requests where workspace_id = ${ctx.workspace.id} and person_id = ${personId} order by start_date desc limit 500`;
  return rows.map(toTimeOff);
}

export interface PolicyBalance {
  policy: PolicyRow;
  balance: Balance;
}

/** Balance per active policy for a person as of `today`. */
export async function balancesFor(sql: Sql, ctx: ModuleContext, person: Person, today: IsoDay, policies?: PolicyRow[]): Promise<PolicyBalance[]> {
  const pols = policies ?? (await listPolicies(sql, ctx));
  const year = Number(today.slice(0, 4));
  const rows = await sql`select policy_id, extract(year from start_date)::int as y, status, sum(days) as days from one_erp.timeoff_requests
    where workspace_id = ${ctx.workspace.id} and person_id = ${person.id} and status in ('approved','pending')
      and start_date >= ${`${year - 1}-01-01`} and start_date <= ${`${year}-12-31`}
    group by policy_id, y, status`;
  const usage = (pid: string, y: number, status: string) => n(rows.find((r) => String(r.policy_id) === pid && n(r.y) === y && r.status === status)?.days);
  return pols.map((policy) => ({
    policy,
    balance: policyBalance(policy, person, today, { used: usage(policy.id, year, "approved"), pending: usage(policy.id, year, "pending") }, { used: usage(policy.id, year - 1, "approved"), pending: 0 }),
  }));
}

/** Principal id of a person's manager (if the manager is linked to a member). */
export async function managerPrincipal(sql: Sql, ctx: ModuleContext, person: Person): Promise<string | null> {
  if (!person.managerId) return null;
  const [r] = await sql`select principal_id from one_erp.people where workspace_id = ${ctx.workspace.id} and id = ${person.managerId}`;
  return r?.principal_id ? String(r.principal_id) : null;
}

/** Everyone who may approve this person's requests (owner/admin users + their manager). */
export async function approversFor(sql: Sql, ctx: ModuleContext, person: Person): Promise<string[]> {
  const members = await ctx.members();
  return approverIds(members.map((m) => ({ id: m.principal.id, kind: m.principal.kind, roleId: m.roleId })), await managerPrincipal(sql, ctx, person));
}

/** Who is asked to decide on this person's requests (their manager with a login, else owners/admins). */
export async function askedFor(sql: Sql, ctx: ModuleContext, person: Person): Promise<string[]> {
  const members = await ctx.members();
  return askedApprovers(members.map((m) => ({ id: m.principal.id, kind: m.principal.kind, roleId: m.roleId })), await managerPrincipal(sql, ctx, person));
}

/** May the current principal decide on this person's time off / timesheets? (permission, or their manager) */
export async function mayDecide(sql: Sql, ctx: ModuleContext, person: Person, kind: "timeoff" | "timesheet"): Promise<boolean> {
  if (ctx.can(kind === "timeoff" ? PERM.timeoffApprove : PERM.timesheetApprove)) return true;
  return (await managerPrincipal(sql, ctx, person)) === ctx.principal.id;
}

/** Ids of people whose manager is the current principal's person. */
export async function myReportIds(sql: Sql, ctx: ModuleContext): Promise<string[]> {
  const rows = await sql`select p.id from one_erp.people p join one_erp.people m on m.id = p.manager_id and m.workspace_id = p.workspace_id
    where p.workspace_id = ${ctx.workspace.id} and m.principal_id = ${ctx.principal.id}`;
  return rows.map((r) => String(r.id));
}

/** May the current principal see this person's time off / timesheets? (self, manager, approver, HR) */
export async function maySeeWork(sql: Sql, ctx: ModuleContext, person: Person, kind: "timeoff" | "timesheet"): Promise<boolean> {
  if (person.principalId && person.principalId === ctx.principal.id) return true;
  if (ctx.can(PERM.peopleManage)) return true;
  return mayDecide(sql, ctx, person, kind);
}

export interface TimesheetRow {
  id: string;
  personId: string;
  weekStart: IsoDay;
  status: "draft" | "submitted" | "approved" | "rejected";
  submittedAt: string | null;
  decidedBy: string | null;
  decisionNote: string;
}

export function toTimesheet(r: Record<string, unknown>): TimesheetRow {
  return {
    id: String(r.id),
    personId: String(r.person_id),
    weekStart: day(r.week_start),
    status: r.status as TimesheetRow["status"],
    submittedAt: r.submitted_at ? new Date(r.submitted_at as string).toISOString() : null,
    decidedBy: r.decided_by ? String(r.decided_by) : null,
    decisionNote: String(r.decision_note ?? ""),
  };
}

export interface EntryRow {
  id: string;
  timesheetId: string;
  date: IsoDay;
  hours: number;
  billable: boolean;
  partyId: string | null;
  partyName: string | null;
  description: string;
  invoicedLineId: string | null;
}

export function toEntry(r: Record<string, unknown>): EntryRow {
  return {
    id: String(r.id),
    timesheetId: String(r.timesheet_id),
    date: day(r.day),
    hours: n(r.hours),
    billable: Boolean(r.billable),
    partyId: r.party_id ? String(r.party_id) : null,
    partyName: (r.party_name as string | null) ?? null,
    description: String(r.description ?? ""),
    invoicedLineId: r.invoice_line_id ? String(r.invoice_line_id) : null,
  };
}

export async function entriesFor(sql: Sql, ctx: ModuleContext, timesheetId: string): Promise<EntryRow[]> {
  const rows = await sql`select e.*, p.name as party_name from one_erp.timesheet_entries e left join one_erp.parties p on p.id = e.party_id
    where e.workspace_id = ${ctx.workspace.id} and e.timesheet_id = ${timesheetId} order by e.day, e.id`;
  return rows.map(toEntry);
}

export async function getTimesheet(sql: Sql, ctx: ModuleContext, timesheetId: string, lock = false): Promise<TimesheetRow> {
  const [r] = lock
    ? await sql`select * from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and id = ${timesheetId} for update`
    : await sql`select * from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and id = ${timesheetId}`;
  if (!r) throw new NotFoundError("Timesheet");
  return toTimesheet(r);
}

/** Approved hours per person inside [from, to] (for hourly payslips). */
export async function approvedHours(sql: Sql, ctx: ModuleContext, from: IsoDay, to: IsoDay): Promise<Map<string, number>> {
  const rows = await sql`select t.person_id, sum(e.hours) as hours from one_erp.timesheet_entries e
    join one_erp.timesheets t on t.id = e.timesheet_id and t.workspace_id = e.workspace_id
    where e.workspace_id = ${ctx.workspace.id} and t.status = 'approved' and e.day >= ${from} and e.day <= ${to}
    group by t.person_id`;
  return new Map(rows.map((r) => [String(r.person_id), n(r.hours)]));
}

/** Approved billable hours not yet on an invoice, per customer. */
export async function unbilledByCustomer(sql: Sql, ctx: ModuleContext): Promise<{ partyId: string; partyName: string; hours: number; entries: number }[]> {
  const rows = await sql`select e.party_id, p.name as party_name, sum(e.hours) as hours, count(*) as entries from one_erp.timesheet_entries e
    join one_erp.timesheets t on t.id = e.timesheet_id and t.workspace_id = e.workspace_id
    join one_erp.parties p on p.id = e.party_id and p.workspace_id = e.workspace_id
    where e.workspace_id = ${ctx.workspace.id} and t.status = 'approved' and e.billable and e.invoice_line_id is null
    group by e.party_id, p.name order by lower(p.name)`;
  return rows.map((r) => ({ partyId: String(r.party_id), partyName: String(r.party_name), hours: n(r.hours), entries: n(r.entries) }));
}

export interface RunRow {
  id: string;
  number: string | null;
  periodStart: IsoDay;
  periodEnd: IsoDay;
  payDate: IsoDay;
  frequency: Person["payFrequency"];
  currency: string;
  status: "draft" | "finalized";
  entryId: string | null;
  finalizedAt: string | null;
}

export function toRun(r: Record<string, unknown>): RunRow {
  return {
    id: String(r.id),
    number: (r.number as string | null) ?? null,
    periodStart: day(r.period_start),
    periodEnd: day(r.period_end),
    payDate: day(r.pay_date),
    frequency: r.frequency as RunRow["frequency"],
    currency: String(r.currency),
    status: r.status as RunRow["status"],
    entryId: r.entry_id ? String(r.entry_id) : null,
    finalizedAt: r.finalized_at ? new Date(r.finalized_at as string).toISOString() : null,
  };
}

export interface SlipRow {
  id: string;
  runId: string;
  personId: string;
  personName: string;
  principalId: string | null;
  hours: number | null;
  gross: number;
  deductions: { label: string; amount: number }[];
  employerCosts: { label: string; amount: number }[];
  net: number;
  currency: string;
}

export function toSlip(r: Record<string, unknown>): SlipRow {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    personId: String(r.person_id),
    personName: String(r.person_name ?? ""),
    principalId: r.principal_id ? String(r.principal_id) : null,
    hours: nOrNull(r.hours),
    gross: n(r.gross),
    deductions: ((r.deductions as { label: string; amount: number }[] | null) ?? []).map((d) => ({ label: d.label, amount: n(d.amount) })),
    employerCosts: ((r.employer_costs as { label: string; amount: number }[] | null) ?? []).map((d) => ({ label: d.label, amount: n(d.amount) })),
    net: n(r.net),
    currency: String(r.currency),
  };
}

export async function getRun(sql: Sql, ctx: ModuleContext, runId: string, lock = false): Promise<RunRow> {
  const [r] = lock
    ? await sql`select * from one_erp.payroll_runs where workspace_id = ${ctx.workspace.id} and id = ${runId} for update`
    : await sql`select * from one_erp.payroll_runs where workspace_id = ${ctx.workspace.id} and id = ${runId}`;
  if (!r) throw new NotFoundError("Payroll run");
  return toRun(r);
}

export async function slipsFor(sql: Sql, ctx: ModuleContext, runId: string): Promise<SlipRow[]> {
  const rows = await sql`select s.*, p.name as person_name, p.principal_id from one_erp.payslips s join one_erp.people p on p.id = s.person_id
    where s.workspace_id = ${ctx.workspace.id} and s.run_id = ${runId} order by lower(p.name)`;
  return rows.map(toSlip);
}

/** Ledger lines of a posted entry (account code/name, debit, credit) for display and checks. */
export async function entryLines(sql: Sql, ctx: ModuleContext, entryId: string): Promise<{ accountCode: string; accountName: string; debit: number; credit: number; memo: string }[]> {
  const rows = await sql`select a.code, a.name, l.debit, l.credit, l.memo from one_erp.journal_lines l join one_erp.accounts a on a.id = l.account_id
    where l.workspace_id = ${ctx.workspace.id} and l.entry_id = ${entryId} order by l.debit desc, a.code`;
  return rows.map((r) => ({ accountCode: String(r.code), accountName: String(r.name), debit: n(r.debit), credit: n(r.credit), memo: String(r.memo ?? "") }));
}
