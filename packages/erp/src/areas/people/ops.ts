/**
 * People area ops: people records, time off, timesheets, payroll. One mutation = one op; the same op runs from
 * forms, the agent API and agent tools. Every op: permission/own-record check -> tx { write, audit, search, event, notify }.
 */
import type { ModuleContext, Sql } from "@one/contract";
import type { Op, OpResult } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { bool, currencyField, dateField, firstDelivery, id, idOrNull, moneyField, n, NotFoundError, str, strOrNull, today, tx, UserError, type Input } from "../../server/util.ts";
import { claimNumber, getBooks, systemAccounts } from "../../server/books.ts";
import { postEntry } from "../../server/ledger.ts";
import { postPayroll } from "../../domain/posting.ts";
import { MoneyError } from "../../domain/money.ts";
import { canApprove, PAYROLL, TIME_OFF, TIMESHEET, transition, TransitionError, type Machine } from "../../domain/workflow.ts";
import { draftPayslip, finalizePayslip, requestedDays, timesheetTotals, validateTimeOff, validateTimesheet, type TimesheetEntry } from "../../domain/people.ts";
import { startOfWeek, type IsoDay } from "../../domain/dates.ts";
import {
  approversFor, approvedHours, askedFor, balancesFor, entriesFor, getPerson, getRun, getTimesheet, listPolicies, mayDecide, myPerson, slipsFor, timeOffFor, toPerson, toTimeOff,
  type Person, type RunRow,
} from "./data.ts";
import { EMPLOYMENT_TYPES, PAY_FREQUENCIES, PAY_TYPES, parseAmountRows as amountRows, parseStandingRows as standingRows, RowError } from "./lib.ts";

function rowsOrUserError<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof RowError) throw new UserError(e.message);
    throw e;
  }
}
const parseStandingRows: typeof standingRows = (...a) => rowsOrUserError(() => standingRows(...a));
const parseAmountRows: typeof amountRows = (...a) => rowsOrUserError(() => amountRows(...a));

const has = (i: Input, k: string) => k in i || `${k}Cents` in i;
const rowsPresent = (i: Input, prefix: string) => prefix in i || `${prefix}_label_0` in i;

function step<S extends string, A extends string>(m: Machine<S, A>, from: S, action: A, what: string): S {
  try {
    return transition(m, from, action);
  } catch (e) {
    if (e instanceof TransitionError) throw new UserError(`This ${what} is ${from.replace(/_/g, " ")}, so it can't be ${action === "reopen" ? "reopened" : `${action}${action.endsWith("e") ? "d" : "ed"}`}.`);
    throw e;
  }
}

function money(e: unknown): never {
  if (e instanceof MoneyError) throw new UserError(e.message);
  throw e;
}

function personSearchDoc(ctx: ModuleContext, p: Person) {
  return { type: "person", id: p.id, title: p.name, body: [p.jobTitle, p.department].filter(Boolean).join(" · "), url: ctx.href("people", p.id), permission: PERM.peopleView };
}

/* ───────────────────────── people ───────────────────────── */

async function savePerson(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const pid = idOrNull(i, "id");
  const members = await ctx.members();
  const base = await tx(ctx, (sql) => getBooks(sql, ctx));
  return tx(ctx, async (sql) => {
    const cur = pid ? await getPerson(sql, ctx, pid) : null;
    const pick = <T,>(k: string, read: () => T, dflt: T): T => (cur && !has(i, k) ? dflt : read());
    const name = pick("name", () => str(i, "name", { required: true, max: 200, label: "Name" }), cur?.name ?? "");
    const email = pick("email", () => strOrNull(i, "email", 320), cur?.email ?? null);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("Enter a valid email", [{ path: "email", message: "Invalid" }]);
    const phone = pick("phone", () => strOrNull(i, "phone", 50), cur?.phone ?? null);
    const jobTitle = pick("jobTitle", () => str(i, "jobTitle", { max: 200 }), cur?.jobTitle ?? "");
    const department = pick("department", () => str(i, "department", { max: 200 }), cur?.department ?? "");
    const employmentType = pick("employmentType", () => str(i, "employmentType") || "full_time", cur?.employmentType ?? "full_time");
    if (!EMPLOYMENT_TYPES.some((t) => t.value === employmentType)) throw new UserError("Pick a type of work", [{ path: "employmentType", message: "Invalid" }]);
    const startDate = pick("startDate", () => dateField(i, "startDate", { label: "Start date" }), cur?.startDate ?? null);
    const endDate = pick("endDate", () => dateField(i, "endDate", { label: "Last day" }), cur?.endDate ?? null);
    if (startDate && endDate && endDate < startDate) throw new UserError("The last day is before the start date", [{ path: "endDate", message: "Before start" }]);

    // manager: must exist, not self, no loops
    const managerId = pick("managerId", () => idOrNull(i, "managerId"), cur?.managerId ?? null);
    if (managerId) {
      if (managerId === pid) throw new UserError("Someone can't be their own manager", [{ path: "managerId", message: "Invalid" }]);
      let walk: string | null = managerId;
      for (let k = 0; walk && k < 50; k++) {
        const [m]: Record<string, unknown>[] = await sql`select id, manager_id from one_erp.people where workspace_id = ${ctx.workspace.id} and id = ${walk}`;
        if (!m) throw new UserError("That manager no longer exists", [{ path: "managerId", message: "Not found" }]);
        walk = m.manager_id ? String(m.manager_id) : null;
        if (walk && walk === pid) throw new UserError("That would make a reporting loop", [{ path: "managerId", message: "Loop" }]);
      }
    }

    // linked member: optional; "me" = the caller
    let principalId = cur?.principalId ?? null;
    if ("principalId" in i) {
      const raw = str(i, "principalId");
      principalId = raw === "me" ? ctx.principal.id : raw || null;
      if (principalId && !members.some((m) => m.principal.id === principalId)) throw new UserError("That member isn't in this workspace", [{ path: "principalId", message: "Not a member" }]);
      if (principalId) {
        const [other] = await sql`select name from one_erp.people where workspace_id = ${ctx.workspace.id} and principal_id = ${principalId} ${pid ? sql`and id <> ${pid}` : sql``}`;
        if (other) throw new UserError(`That member is already linked to ${String(other.name)}`, [{ path: "principalId", message: "Already linked" }]);
      }
    }

    const payType = pick("payType", () => str(i, "payType") || "none", cur?.payType ?? "none");
    if (!PAY_TYPES.some((t) => t.value === payType)) throw new UserError("Pick how this person is paid", [{ path: "payType", message: "Invalid" }]);
    const payCurrency = pick("payCurrency", () => currencyField(i, "payCurrency", base.baseCurrency), cur?.payCurrency ?? base.baseCurrency);
    const payRate = pick("payRate", () => moneyField(i, "payRate", payCurrency, { label: "Pay" }) ?? 0, cur?.payRate ?? 0);
    if (payType !== "none" && payRate <= 0) throw new UserError(payType === "salary" ? "Enter the yearly salary" : "Enter the hourly rate", [{ path: "payRate", message: "Required" }]);
    const payFrequency = pick("payFrequency", () => str(i, "payFrequency") || "monthly", cur?.payFrequency ?? "monthly");
    if (!PAY_FREQUENCIES.some((t) => t.value === payFrequency)) throw new UserError("Pick how often they are paid", [{ path: "payFrequency", message: "Invalid" }]);
    const hourlyBillRate = pick("hourlyBillRate", () => moneyField(i, "hourlyBillRate", payCurrency, { label: "Billing rate" }) ?? 0, cur?.hourlyBillRate ?? 0);
    const deductions = cur && !rowsPresent(i, "deductions") ? cur.deductions : parseStandingRows(i, "deductions", payCurrency);
    const employerCosts = cur && !rowsPresent(i, "employerCosts") ? cur.employerCosts : parseStandingRows(i, "employerCosts", payCurrency);
    const sensitive = { ...(cur?.sensitive ?? {}) };
    for (const k of ["address", "bankDetails", "emergencyContact", "notes"] as const) if (k in i) sensitive[k] = str(i, k, { max: 2000 });

    const vals = {
      principal_id: principalId, name, email, phone, job_title: jobTitle, department, manager_id: managerId, start_date: startDate, end_date: endDate,
      employment_type: employmentType, pay_type: payType, pay_rate: payType === "none" ? 0 : payRate, pay_currency: payCurrency, pay_frequency: payFrequency,
      deductions: sql.json(deductions as never), employer_costs: sql.json(employerCosts as never), hourly_bill_rate: hourlyBillRate, sensitive: sql.json(sensitive as never),
    };
    let row;
    if (pid) {
      [row] = await sql`update one_erp.people set ${sql(vals)}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${pid} returning *`;
    } else {
      [row] = await sql`insert into one_erp.people ${sql({ ...vals, workspace_id: ctx.workspace.id })} returning *`;
    }
    const p = toPerson(row!);
    await ctx.audit.log({ action: pid ? "erp.person.updated" : "erp.person.created", targetType: "person", targetId: p.id });
    await ctx.search.index(personSearchDoc(ctx, p));
    return { id: p.id, redirect: `people/${p.id}`, message: pid ? "Saved" : `${p.name} added`, data: { id: p.id, name: p.name } };
  });
}

/* ───────────────────────── time off ───────────────────────── */

/** The person an own-record op acts for: given personId (needs HR rights unless it is yourself) or your own. */
async function actingPerson(sql: Sql, ctx: ModuleContext, i: Input): Promise<Person> {
  const pid = idOrNull(i, "personId");
  if (pid) {
    const p = await getPerson(sql, ctx, pid);
    if (p.principalId !== ctx.principal.id) ctx.requirePermission(PERM.peopleManage);
    return p;
  }
  const me = await myPerson(sql, ctx);
  if (!me) throw new UserError("Your account isn't linked to a person yet. Ask an admin to add you in People.");
  return me;
}

async function requestTimeOff(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const now = await today(ctx);
  const startDate = dateField(i, "startDate", { required: true, label: "First day" })!;
  const endDate = dateField(i, "endDate", { label: "Last day" }) ?? startDate;
  const halfDayStart = bool(i, "halfDayStart");
  const halfDayEnd = bool(i, "halfDayEnd");
  const note = str(i, "note", { max: 1000 });
  return tx(ctx, async (sql) => {
    const person = await actingPerson(sql, ctx, i);
    if (person.archivedAt) throw new UserError(`${person.name} has left, so they can't book time off`);
    const policies = await listPolicies(sql, ctx);
    if (!policies.length) throw new UserError("There is no time-off policy yet. Ask an admin to add one.");
    const policyId = idOrNull(i, "policyId");
    const policy = policyId ? policies.find((p) => p.id === policyId) : (policies.find((p) => p.isDefault) ?? policies[0]);
    if (!policy) throw new UserError("Pick a type of time off", [{ path: "policyId", message: "Invalid" }]);
    const req = { startDate, endDate, halfDayStart, halfDayEnd };
    const bal = (await balancesFor(sql, ctx, person, now, [policy]))[0]!.balance;
    const existing = await timeOffFor(sql, ctx, person.id);
    const errs = validateTimeOff(req, policy, bal.available, existing);
    if (errs.length) throw new UserError(errs.join(". "));
    const days = requestedDays(req);
    const [r] = await sql`insert into one_erp.timeoff_requests (workspace_id, person_id, policy_id, start_date, end_date, half_day_start, half_day_end, days, note, created_by)
      values (${ctx.workspace.id}, ${person.id}, ${policy.id}, ${startDate}, ${endDate}, ${halfDayStart}, ${halfDayEnd}, ${days}, ${note}, ${ctx.principal.id}) returning id`;
    const requestId = String(r!.id);
    await ctx.audit.log({ action: "erp.timeoff.requested", targetType: "timeoff_request", targetId: requestId, data: { personId: person.id, days } });
    await ctx.events.publish("erp.timeoff.requested", { requestId, personId: person.id, days });
    const to = (await askedFor(sql, ctx, person)).filter((x) => x !== ctx.principal.id);
    if (to.length)
      await ctx.notify({ to, kind: "erp.approval_needed", title: `${person.name} asked for ${days} day${days === 1 ? "" : "s"} off (${startDate}${endDate !== startDate ? ` to ${endDate}` : ""})`, link: `${ctx.href("people", "time-off")}?view=approve`, groupKey: "erp:timeoff-approvals" });
    return { id: requestId, message: `Requested ${days} day${days === 1 ? "" : "s"} off`, data: { id: requestId, days, status: "pending" } };
  });
}

async function decideTimeOff(ctx: ModuleContext, i: Input, action: "approve" | "reject"): Promise<OpResult> {
  const rid = id(i, "id");
  const note = str(i, "note", { max: 1000 });
  return tx(ctx, async (sql) => {
    const [r] = await sql`select * from one_erp.timeoff_requests where workspace_id = ${ctx.workspace.id} and id = ${rid} for update`;
    if (!r) throw new NotFoundError("Time-off request");
    const req = toTimeOff(r);
    const person = await getPerson(sql, ctx, req.personId);
    if (!(await mayDecide(sql, ctx, person, "timeoff"))) ctx.requirePermission(PERM.timeoffApprove);
    const requester = person.principalId ?? req.createdBy ?? "";
    if (!canApprove(requester, ctx.principal.id, (await approversFor(sql, ctx, person)).length)) throw new UserError("You can't decide on your own time off. Another approver needs to do it.");
    const status = step(TIME_OFF, req.status, action, "request") as "approved" | "rejected";
    await sql`update one_erp.timeoff_requests set status = ${status}, decided_by = ${ctx.principal.id}, decided_at = now(), decision_note = ${note}
      where workspace_id = ${ctx.workspace.id} and id = ${rid}`;
    await ctx.audit.log({ action: `erp.timeoff.${status}`, targetType: "timeoff_request", targetId: rid, data: { personId: person.id } });
    await ctx.events.publish("erp.timeoff.decided", { requestId: rid, personId: person.id, status });
    if (person.principalId && person.principalId !== ctx.principal.id)
      await ctx.notify({ to: [person.principalId], kind: "erp.decision", title: `Your time off ${req.startDate}${req.endDate !== req.startDate ? ` to ${req.endDate}` : ""} was ${status}${note ? `: ${note}` : ""}`, link: ctx.href("people", "time-off") });
    return { id: rid, message: status === "approved" ? "Time off approved" : "Time off declined", data: { id: rid, status } };
  });
}

/* ───────────────────────── timesheets ───────────────────────── */

async function sheetOwnerCheck(sql: Sql, ctx: ModuleContext, personId: string): Promise<Person> {
  const p = await getPerson(sql, ctx, personId);
  if (p.principalId !== ctx.principal.id) ctx.requirePermission(PERM.peopleManage);
  return p;
}

function toDomainEntries(rows: { id: string; date: IsoDay; hours: number; billable: boolean; partyId: string | null; description: string; invoicedLineId: string | null }[]): TimesheetEntry[] {
  return rows.map((e) => ({ id: e.id, date: e.date, hours: e.hours, billable: e.billable, partyId: e.partyId, description: e.description, invoicedLineId: e.invoicedLineId }));
}

async function addEntry(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const date = dateField(i, "date", { required: true, label: "Day" })!;
  const hours = Number(str(i, "hours", { required: true, label: "Hours" }).replace(",", "."));
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new UserError("Hours must be more than 0 and at most 24", [{ path: "hours", message: "Invalid" }]);
  const billable = bool(i, "billable");
  const partyId = idOrNull(i, "partyId");
  const description = str(i, "description", { max: 500 });
  const weekStart = startOfWeek(date, 1);
  return tx(ctx, async (sql) => {
    const person = await actingPerson(sql, ctx, i);
    if (partyId) {
      const [p] = await sql`select id from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId} and kind in ('customer','both')`;
      if (!p) throw new UserError("That customer doesn't exist", [{ path: "partyId", message: "Not found" }]);
    }
    await sql`insert into one_erp.timesheets (workspace_id, person_id, week_start) values (${ctx.workspace.id}, ${person.id}, ${weekStart}) on conflict (workspace_id, person_id, week_start) do nothing`;
    const [s] = await sql`select id, status from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and person_id = ${person.id} and week_start = ${weekStart} for update`;
    const sheetId = String(s!.id);
    if (s!.status === "submitted" || s!.status === "approved") throw new UserError(s!.status === "approved" ? "This week is already approved." : "This week is waiting for approval. Withdraw it to make changes.");
    const entries = await entriesFor(sql, ctx, sheetId);
    const next = [...toDomainEntries(entries), { id: "new", date, hours, billable, partyId, description, invoicedLineId: null }];
    const errs = validateTimesheet(weekStart, next);
    if (errs.length) throw new UserError(errs.join(". "));
    const [e] = await sql`insert into one_erp.timesheet_entries (workspace_id, timesheet_id, day, hours, billable, party_id, description)
      values (${ctx.workspace.id}, ${sheetId}, ${date}, ${hours}, ${billable}, ${partyId}, ${description}) returning id`;
    await ctx.audit.log({ action: "erp.timesheet.entry_added", targetType: "timesheet", targetId: sheetId, data: { hours, date } });
    return { id: String(e!.id), message: `Added ${hours} h`, data: { timesheetId: sheetId, entryId: String(e!.id), weekStart } };
  });
}

async function removeEntry(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const eid = id(i, "id");
  return tx(ctx, async (sql) => {
    const [e] = await sql`select e.timesheet_id, t.person_id, t.status from one_erp.timesheet_entries e join one_erp.timesheets t on t.id = e.timesheet_id
      where e.workspace_id = ${ctx.workspace.id} and e.id = ${eid}`;
    if (!e) throw new NotFoundError("Entry");
    await sheetOwnerCheck(sql, ctx, String(e.person_id));
    if (e.status === "submitted" || e.status === "approved") throw new UserError("This week can't be changed right now.");
    await sql`delete from one_erp.timesheet_entries where workspace_id = ${ctx.workspace.id} and id = ${eid}`;
    await ctx.audit.log({ action: "erp.timesheet.entry_removed", targetType: "timesheet", targetId: String(e.timesheet_id) });
    return { id: eid, message: "Removed" };
  });
}

async function sheetFromInput(sql: Sql, ctx: ModuleContext, i: Input): Promise<string> {
  const sid = idOrNull(i, "id");
  if (sid) return sid;
  const week = dateField(i, "weekStart", { required: true, label: "Week" })!;
  const person = await actingPerson(sql, ctx, i);
  const [s] = await sql`select id from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and person_id = ${person.id} and week_start = ${startOfWeek(week, 1)}`;
  if (!s) throw new UserError("There are no hours for that week yet");
  return String(s.id);
}

async function submitSheet(ctx: ModuleContext, i: Input): Promise<OpResult> {
  return tx(ctx, async (sql) => {
    const sid = await sheetFromInput(sql, ctx, i);
    const sheet = await getTimesheet(sql, ctx, sid, true);
    const person = await sheetOwnerCheck(sql, ctx, sheet.personId);
    const entries = await entriesFor(sql, ctx, sid);
    if (!entries.length) throw new UserError("Add some hours before submitting");
    const errs = validateTimesheet(sheet.weekStart, toDomainEntries(entries));
    if (errs.length) throw new UserError(errs.join(". "));
    step(TIMESHEET, sheet.status, "submit", "timesheet");
    const { total } = timesheetTotals(toDomainEntries(entries));
    await sql`update one_erp.timesheets set status = 'submitted', submitted_at = now(), decided_by = null, decided_at = null, decision_note = '' where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
    await ctx.audit.log({ action: "erp.timesheet.submitted", targetType: "timesheet", targetId: sid, data: { hours: total } });
    await ctx.events.publish("erp.timesheet.submitted", { timesheetId: sid, personId: person.id, hours: total });
    const to = (await askedFor(sql, ctx, person)).filter((x) => x !== ctx.principal.id);
    if (to.length)
      await ctx.notify({ to, kind: "erp.approval_needed", title: `${person.name} submitted ${total} h for the week of ${sheet.weekStart}`, link: `${ctx.href("people", "timesheets")}?view=approve`, groupKey: "erp:timesheet-approvals" });
    return { id: sid, message: "Sent for approval", data: { id: sid, status: "submitted", hours: total } };
  });
}

async function decideSheet(ctx: ModuleContext, i: Input, action: "approve" | "reject"): Promise<OpResult> {
  const sid = id(i, "id");
  const note = str(i, "note", { max: 1000 });
  return tx(ctx, async (sql) => {
    const sheet = await getTimesheet(sql, ctx, sid, true);
    const person = await getPerson(sql, ctx, sheet.personId);
    if (!(await mayDecide(sql, ctx, person, "timesheet"))) ctx.requirePermission(PERM.timesheetApprove);
    if (!canApprove(person.principalId ?? "", ctx.principal.id, (await approversFor(sql, ctx, person)).length)) throw new UserError("You can't approve your own timesheet. Another approver needs to do it.");
    const status = step(TIMESHEET, sheet.status, action, "timesheet");
    await sql`update one_erp.timesheets set status = ${status}, decided_by = ${ctx.principal.id}, decided_at = now(), decision_note = ${note} where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
    await ctx.audit.log({ action: `erp.timesheet.${status}`, targetType: "timesheet", targetId: sid });
    if (person.principalId && person.principalId !== ctx.principal.id)
      await ctx.notify({ to: [person.principalId], kind: "erp.decision", title: `Your timesheet for the week of ${sheet.weekStart} was ${status}${note ? `: ${note}` : ""}`, link: `${ctx.href("people", "timesheets")}?week=${sheet.weekStart}` });
    return { id: sid, message: status === "approved" ? "Timesheet approved" : "Timesheet sent back", data: { id: sid, status } };
  });
}

/* ───────────────────────── payroll ───────────────────────── */

/** (Re)build payslips for a draft run from pay profiles + approved hours. Returns [created, skipped names]. */
async function prefillSlips(sql: Sql, ctx: ModuleContext, run: RunRow, baseCurrency: string): Promise<{ created: number; skipped: string[] }> {
  const rows = await sql`select * from one_erp.people where workspace_id = ${ctx.workspace.id} and pay_type <> 'none'
    and (start_date is null or start_date <= ${run.periodEnd}) and (end_date is null or end_date >= ${run.periodStart})
    and (archived_at is null or end_date >= ${run.periodStart}) order by lower(name)`;
  const hours = await approvedHours(sql, ctx, run.periodStart, run.periodEnd);
  let created = 0;
  const skipped: string[] = [];
  for (const p of rows.map(toPerson)) {
    if (p.payFrequency !== run.frequency || (p.payCurrency ?? baseCurrency) !== run.currency) {
      skipped.push(p.name);
      continue;
    }
    const h = hours.get(p.id) ?? 0;
    if (p.payType === "hourly" && h <= 0) {
      skipped.push(p.name);
      continue;
    }
    let d;
    try {
      d = draftPayslip({ payType: p.payType, payRate: p.payRate, deductions: p.deductions, employerCosts: p.employerCosts }, run.frequency, h, {
        start: run.periodStart, end: run.periodEnd, employedFrom: p.startDate ?? undefined, employedTo: p.endDate,
      });
    } catch (e) {
      money(e);
    }
    await sql`insert into one_erp.payslips (workspace_id, run_id, person_id, hours, gross, deductions, employer_costs, net, currency)
      values (${ctx.workspace.id}, ${run.id}, ${p.id}, ${d.hours}, ${d.gross}, ${sql.json(d.deductions as never)}, ${sql.json(d.employerCosts as never)}, ${d.net}, ${run.currency})
      on conflict (run_id, person_id) do nothing`;
    created++;
  }
  return { created, skipped };
}

async function createRun(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const periodStart = dateField(i, "periodStart", { required: true, label: "Period start" })!;
  const periodEnd = dateField(i, "periodEnd", { required: true, label: "Period end" })!;
  if (periodEnd < periodStart) throw new UserError("The period ends before it starts", [{ path: "periodEnd", message: "Before start" }]);
  const payDate = dateField(i, "payDate", { label: "Pay date" }) ?? periodEnd;
  const frequency = str(i, "frequency") || "monthly";
  if (!PAY_FREQUENCIES.some((f) => f.value === frequency)) throw new UserError("Pick how often this payroll runs", [{ path: "frequency", message: "Invalid" }]);
  return tx(ctx, async (sql) => {
    const books = await getBooks(sql, ctx);
    const currency = currencyField(i, "currency", books.baseCurrency);
    if (currency !== books.baseCurrency) throw new UserError(`Payroll is recorded in your base currency (${books.baseCurrency})`, [{ path: "currency", message: "Base currency only" }]);
    const [r] = await sql`insert into one_erp.payroll_runs (workspace_id, period_start, period_end, pay_date, frequency, currency, created_by)
      values (${ctx.workspace.id}, ${periodStart}, ${periodEnd}, ${payDate}, ${frequency}, ${currency}, ${ctx.principal.id}) returning *`;
    const run = await getRun(sql, ctx, String(r!.id));
    const { created, skipped } = await prefillSlips(sql, ctx, run, books.baseCurrency);
    await ctx.audit.log({ action: "erp.payroll.created", targetType: "payroll_run", targetId: run.id, data: { payslips: created } });
    return { id: run.id, redirect: `payroll/${run.id}`, message: `Draft payroll with ${created} payslip${created === 1 ? "" : "s"}`, data: { id: run.id, payslips: created, skipped } };
  });
}

async function draftRunFor(sql: Sql, ctx: ModuleContext, runId: string): Promise<RunRow> {
  const run = await getRun(sql, ctx, runId, true);
  if (run.status !== "draft") throw new UserError("This payroll is finalized and can't change. Record a correction in the next run.");
  return run;
}

async function saveSlip(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const sid = id(i, "id");
  return tx(ctx, async (sql) => {
    const [s] = await sql`select * from one_erp.payslips where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
    if (!s) throw new NotFoundError("Payslip");
    const run = await draftRunFor(sql, ctx, String(s.run_id));
    const gross = has(i, "gross") ? (moneyField(i, "gross", run.currency, { required: true, label: "Gross pay" }) ?? 0) : n(s.gross);
    const deductions = rowsPresent(i, "deductions") ? parseAmountRows(i, "deductions", run.currency) : ((s.deductions as { label: string; amount: number }[]) ?? []);
    const employerCosts = rowsPresent(i, "employerCosts") ? parseAmountRows(i, "employerCosts", run.currency) : ((s.employer_costs as { label: string; amount: number }[]) ?? []);
    let d;
    try {
      d = finalizePayslip({ gross, hours: s.hours === null ? null : n(s.hours), deductions, employerCosts, net: 0 });
    } catch (e) {
      money(e);
    }
    await sql`update one_erp.payslips set gross = ${d.gross}, deductions = ${sql.json(d.deductions as never)}, employer_costs = ${sql.json(d.employerCosts as never)}, net = ${d.net}
      where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
    await ctx.audit.log({ action: "erp.payslip.updated", targetType: "payslip", targetId: sid });
    return { id: sid, message: "Payslip saved", data: { id: sid, gross: d.gross, net: d.net } };
  });
}

async function finalizeRun(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const rid = id(i, "id");
  return tx(ctx, async (sql) => {
    const run = await draftRunFor(sql, ctx, rid);
    step(PAYROLL, run.status, "finalize", "payroll");
    const books = await getBooks(sql, ctx);
    if (run.currency !== books.baseCurrency) throw new UserError(`Payroll is recorded in your base currency (${books.baseCurrency})`);
    const slips = await slipsFor(sql, ctx, rid);
    if (!slips.length) throw new UserError("There are no payslips in this run");
    const acc = await systemAccounts(sql, ctx);
    let draft;
    try {
      draft = postPayroll(rid, run.payDate, slips.map((s) => ({ personId: s.personId, gross: s.gross, deductions: s.deductions, employerCosts: s.employerCosts })), {
        wagesExpense: acc.wages, employerCostsExpense: acc.employerCosts, wagesPayable: acc.wagesPayable, liabilityFor: () => acc.deductionsPayable,
      });
    } catch (e) {
      money(e);
    }
    if (!draft) throw new UserError("Every payslip is zero, so there is nothing to record");
    const number = await claimNumber(sql, ctx, "payroll");
    draft.memo = `Payroll ${number} (${run.periodStart} to ${run.periodEnd})`;
    const entryId = await postEntry(sql, ctx, draft);
    await sql`update one_erp.payroll_runs set status = 'finalized', number = ${number}, entry_id = ${entryId}, finalized_by = ${ctx.principal.id}, finalized_at = now()
      where workspace_id = ${ctx.workspace.id} and id = ${rid}`;
    await ctx.audit.log({ action: "erp.payroll.finalized", targetType: "payroll_run", targetId: rid, data: { number, entryId, payslips: slips.length } });
    for (const s of slips) {
      await ctx.search.index({
        type: "payslip", id: s.id, title: `Payslip ${number}: ${s.personName}`, body: `${run.periodStart} to ${run.periodEnd}`,
        url: s.principalId ? ctx.href("people", "me", "payslips") : ctx.href("payroll", rid), permission: s.principalId ? PERM.peopleView : PERM.payrollView,
        visibleTo: s.principalId ? [s.principalId] : undefined,
      });
    }
    await ctx.events.publish("erp.payroll.finalized", { runId: rid, periodStart: run.periodStart, periodEnd: run.periodEnd, payslips: slips.length });
    const to = [...new Set(slips.map((s) => s.principalId).filter((x): x is string => !!x))];
    if (to.length) await ctx.notify({ to, kind: "erp.payslip_ready", title: `Your payslip for ${run.periodStart} to ${run.periodEnd} is ready`, link: ctx.href("people", "me", "payslips") });
    return { id: rid, message: `Payroll ${number} finalized`, data: { id: rid, number, entryId } };
  });
}

/* ───────────────────────── op table ───────────────────────── */

export const PEOPLE_OPS: Record<string, Op> = {
  "person.save": {
    permission: PERM.peopleManage,
    description:
      "Add or update a person. Fields: id?, name, email, phone, jobTitle, department, managerId, startDate, endDate, employmentType (full_time|part_time|contractor|intern), principalId (member id, 'me', or '' to unlink), payType (salary|hourly|none), payRateCents (salary per year / hourly), payFrequency (monthly|semimonthly|biweekly|weekly), payCurrency, hourlyBillRateCents, deductions [{label, fixed?, bps?}], employerCosts [{label, fixed?, bps?}], address, bankDetails, emergencyContact. On update, omitted fields keep their value.",
    run: savePerson,
  },
  "person.archive": {
    permission: PERM.peopleManage,
    description: "Mark a person as having left (archive), or restore with restore=true. Fields: id, endDate?, restore?",
    destructive: true,
    run: async (ctx, i) => {
      const pid = id(i, "id");
      const restore = bool(i, "restore");
      const end = dateField(i, "endDate");
      const now = await today(ctx);
      return tx(ctx, async (sql) => {
        const p = await getPerson(sql, ctx, pid);
        if (restore) await sql`update one_erp.people set archived_at = null, end_date = null, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
        else await sql`update one_erp.people set archived_at = now(), end_date = ${end ?? p.endDate ?? now}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
        await ctx.audit.log({ action: restore ? "erp.person.restored" : "erp.person.archived", targetType: "person", targetId: pid });
        return { id: pid, message: restore ? `${p.name} restored` : `${p.name} moved to former people` };
      });
    },
  },
  "timeoff.request": {
    permission: PERM.timeoffRequest,
    description: "Request time off for yourself (or personId, with people management rights). Fields: startDate, endDate?, halfDayStart?, halfDayEnd?, policyId? (default policy), note?. Working days are counted for you.",
    run: requestTimeOff,
  },
  "timeoff.approve": { permission: null, description: "Approve a pending time-off request (approvers and the person's manager). Fields: id, note?", run: (ctx, i) => decideTimeOff(ctx, i, "approve") },
  "timeoff.reject": { permission: null, description: "Decline a pending time-off request. Fields: id, note?", run: (ctx, i) => decideTimeOff(ctx, i, "reject") },
  "timeoff.cancel": {
    permission: null,
    description: "Cancel a pending or approved time-off request (your own, or as approver/HR). Fields: id",
    destructive: true,
    run: async (ctx, i) => {
      const rid = id(i, "id");
      return tx(ctx, async (sql) => {
        const [r] = await sql`select * from one_erp.timeoff_requests where workspace_id = ${ctx.workspace.id} and id = ${rid} for update`;
        if (!r) throw new NotFoundError("Time-off request");
        const req = toTimeOff(r);
        const person = await getPerson(sql, ctx, req.personId);
        if (person.principalId !== ctx.principal.id && !ctx.can(PERM.peopleManage) && !(await mayDecide(sql, ctx, person, "timeoff"))) ctx.requirePermission(PERM.timeoffApprove);
        step(TIME_OFF, req.status, "cancel", "request");
        await sql`update one_erp.timeoff_requests set status = 'cancelled', decided_by = ${ctx.principal.id}, decided_at = now() where workspace_id = ${ctx.workspace.id} and id = ${rid}`;
        await ctx.audit.log({ action: "erp.timeoff.cancelled", targetType: "timeoff_request", targetId: rid });
        await ctx.events.publish("erp.timeoff.decided", { requestId: rid, personId: person.id, status: "cancelled" });
        return { id: rid, message: "Time off cancelled" };
      });
    },
  },
  "timeoff_policy.save": {
    permission: PERM.peopleManage,
    description: "Add or update a time-off policy. Fields: id?, name, daysPerYear, carryOverMax ('' = no limit), allowNegative?, isDefault?",
    run: async (ctx, i) => {
      const pid = idOrNull(i, "id");
      const name = str(i, "name", { required: true, max: 100, label: "Name" });
      const days = Number(str(i, "daysPerYear", { required: true, label: "Days per year" }));
      if (!Number.isFinite(days) || days < 0 || days > 366) throw new UserError("Days per year must be between 0 and 366", [{ path: "daysPerYear", message: "Invalid" }]);
      const carryRaw = str(i, "carryOverMax");
      const carry = carryRaw === "" ? null : Number(carryRaw);
      if (carry !== null && (!Number.isFinite(carry) || carry < 0)) throw new UserError("Carry-over must be 0 or more (leave empty for no limit)", [{ path: "carryOverMax", message: "Invalid" }]);
      const allowNegative = bool(i, "allowNegative");
      const isDefault = bool(i, "isDefault");
      return tx(ctx, async (sql) => {
        if (isDefault) await sql`update one_erp.timeoff_policies set is_default = false where workspace_id = ${ctx.workspace.id}`;
        let row;
        if (pid) {
          [row] = await sql`update one_erp.timeoff_policies set name = ${name}, days_per_year = ${days}, carry_over_max = ${carry}, allow_negative = ${allowNegative}
            ${isDefault ? sql`, is_default = true` : sql``} where workspace_id = ${ctx.workspace.id} and id = ${pid} returning id`;
          if (!row) throw new NotFoundError("Policy");
        } else {
          [row] = await sql`insert into one_erp.timeoff_policies (workspace_id, name, days_per_year, carry_over_max, allow_negative, is_default)
            values (${ctx.workspace.id}, ${name}, ${days}, ${carry}, ${allowNegative}, ${isDefault}) returning id`;
        }
        await ctx.audit.log({ action: pid ? "erp.timeoff_policy.updated" : "erp.timeoff_policy.created", targetType: "timeoff_policy", targetId: String(row!.id) });
        return { id: String(row!.id), message: pid ? "Policy saved" : `${name} added` };
      });
    },
  },
  "timeoff_policy.archive": {
    permission: PERM.peopleManage,
    description: "Retire a time-off policy (existing requests stay). Fields: id",
    destructive: true,
    run: async (ctx, i) => {
      const pid = id(i, "id");
      return tx(ctx, async (sql) => {
        const [p] = await sql`select is_default from one_erp.timeoff_policies where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
        if (!p) throw new NotFoundError("Policy");
        if (p.is_default) throw new UserError("Make another policy the default first");
        await sql`update one_erp.timeoff_policies set archived_at = now() where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
        await ctx.audit.log({ action: "erp.timeoff_policy.archived", targetType: "timeoff_policy", targetId: pid });
        return { id: pid, message: "Policy retired" };
      });
    },
  },
  "timesheet.add_entry": {
    permission: PERM.timesheetSubmit,
    description: "Add hours to your timesheet (or personId's, with people management rights). Fields: date, hours, billable?, partyId (customer, required when billable), description?",
    run: addEntry,
  },
  "timesheet.remove_entry": { permission: PERM.timesheetSubmit, description: "Remove an entry from a draft timesheet. Fields: id (entry id)", run: removeEntry },
  "timesheet.submit": { permission: PERM.timesheetSubmit, description: "Send a week's timesheet for approval. Fields: id (timesheet) or weekStart (+ personId?)", run: submitSheet },
  "timesheet.reopen": {
    permission: PERM.timesheetSubmit,
    description: "Withdraw a submitted (or sent back) timesheet to edit it. Fields: id",
    run: async (ctx, i) => {
      const sid = id(i, "id");
      return tx(ctx, async (sql) => {
        const sheet = await getTimesheet(sql, ctx, sid, true);
        await sheetOwnerCheck(sql, ctx, sheet.personId);
        step(TIMESHEET, sheet.status, "reopen", "timesheet");
        await sql`update one_erp.timesheets set status = 'draft', submitted_at = null where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
        await ctx.audit.log({ action: "erp.timesheet.reopened", targetType: "timesheet", targetId: sid });
        return { id: sid, message: "You can edit this week again" };
      });
    },
  },
  "timesheet.approve": { permission: null, description: "Approve a submitted timesheet (approvers and the person's manager). Fields: id, note?", run: (ctx, i) => decideSheet(ctx, i, "approve") },
  "timesheet.reject": { permission: null, description: "Send a submitted timesheet back. Fields: id, note?", run: (ctx, i) => decideSheet(ctx, i, "reject") },
  "payroll.create": {
    permission: PERM.payrollManage,
    description: "Start a draft payroll run; payslips are prefilled from salaries and approved hours. Fields: periodStart, periodEnd, payDate?, frequency (monthly|semimonthly|biweekly|weekly), currency? (base only)",
    run: createRun,
  },
  "payroll.refresh": {
    permission: PERM.payrollManage,
    description: "Rebuild every payslip of a draft run from current pay details and approved hours (edits are lost). Fields: id",
    destructive: true,
    run: async (ctx, i) => {
      const rid = id(i, "id");
      return tx(ctx, async (sql) => {
        const run = await draftRunFor(sql, ctx, rid);
        await sql`delete from one_erp.payslips where workspace_id = ${ctx.workspace.id} and run_id = ${rid}`;
        const { created, skipped } = await prefillSlips(sql, ctx, run, (await getBooks(sql, ctx)).baseCurrency);
        await ctx.audit.log({ action: "erp.payroll.refreshed", targetType: "payroll_run", targetId: rid });
        return { id: rid, message: `Rebuilt ${created} payslip${created === 1 ? "" : "s"}`, data: { payslips: created, skipped } };
      });
    },
  },
  "payroll.update_slip": {
    permission: PERM.payrollManage,
    description: "Edit a payslip in a draft run. Fields: id (payslip), grossCents?, deductions [{label, amount}]?, employerCosts [{label, amount}]? (amounts in cents)",
    run: saveSlip,
  },
  "payroll.remove_slip": {
    permission: PERM.payrollManage,
    description: "Take a payslip out of a draft run. Fields: id (payslip)",
    destructive: true,
    run: async (ctx, i) => {
      const sid = id(i, "id");
      return tx(ctx, async (sql) => {
        const [s] = await sql`select run_id from one_erp.payslips where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
        if (!s) throw new NotFoundError("Payslip");
        await draftRunFor(sql, ctx, String(s.run_id));
        await sql`delete from one_erp.payslips where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
        await ctx.audit.log({ action: "erp.payslip.removed", targetType: "payroll_run", targetId: String(s.run_id) });
        return { id: sid, message: "Removed from this run" };
      });
    },
  },
  "payroll.delete": {
    permission: PERM.payrollManage,
    description: "Delete a draft payroll run. Fields: id",
    destructive: true,
    run: async (ctx, i) => {
      const rid = id(i, "id");
      return tx(ctx, async (sql) => {
        await draftRunFor(sql, ctx, rid);
        await sql`delete from one_erp.payroll_runs where workspace_id = ${ctx.workspace.id} and id = ${rid}`;
        await ctx.audit.log({ action: "erp.payroll.deleted", targetType: "payroll_run", targetId: rid });
        return { id: rid, redirect: "payroll", message: "Draft deleted" };
      });
    },
  },
  "payroll.finalize": {
    permission: PERM.payrollManage,
    description: "Finalize a draft payroll run: numbers it, records wages in the books and makes payslips available to each person. Fields: id",
    destructive: true,
    run: finalizeRun,
  },
};

/** core.member.removed -> unlink the person (never deletes HR records). Idempotent. */
export async function onMemberRemoved(ev: { id: string; payload: { principalId: string } }, ctx: ModuleContext): Promise<void> {
  await tx(ctx, async (sql) => {
    if (!(await firstDelivery(sql, ctx, "people-member-removed", ev.id))) return;
    const rows = await sql`update one_erp.people set principal_id = null, updated_at = now() where workspace_id = ${ctx.workspace.id} and principal_id = ${ev.payload.principalId} returning id`;
    for (const r of rows) await ctx.audit.log({ action: "erp.person.unlinked", targetType: "person", targetId: String(r.id), data: { reason: "member removed" } });
  });
}
