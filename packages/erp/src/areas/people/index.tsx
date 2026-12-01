/** ERP area "people": directory, time off, timesheets, payroll records. See ../../server/area.ts for the shape. */
import { on, type AgentTool, type ModuleContext } from "@one/contract";
import { opTool, type Area } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { day, NotFoundError, today, tx } from "../../server/util.ts";
import { pdfResponse, renderPdf } from "../../server/pdf.ts";
import { money } from "../../ui/fmt.ts";
import { addDays, startOfWeek } from "../../domain/dates.ts";
import { timesheetTotals } from "../../domain/people.ts";
import { balancesFor, entriesFor, entryLines, fullPerson, getPerson, getRun, listPeople, listPolicies, myPerson, publicPerson, slipsFor, timeOffFor, toRun, toSlip, toTimesheet, unbilledByCustomer } from "./data.ts";
import { onMemberRemoved, PEOPLE_OPS } from "./ops.ts";
import { hoursLabel } from "./lib.ts";
import { directoryPage, myPayslipsPage, personFormPage } from "./pages-people.tsx";
import { policiesPage, timeOffPage, timeOffQueue } from "./pages-timeoff.tsx";
import { timesheetQueue, timesheetsPage } from "./pages-timesheets.tsx";
import { newRunPage, payrollPage } from "./pages-payroll.tsx";
import { seedPeopleDemo } from "./demo.ts";

const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Who is off between two days (approved only). Names + dates, nothing private. */
async function whoIsOff(ctx: ModuleContext, from: string, to: string) {
  ctx.requirePermission(PERM.peopleView);
  return tx(ctx, async (sql) => {
    const rows = await sql`select r.start_date, r.end_date, p.id as person_id, p.name from one_erp.timeoff_requests r join one_erp.people p on p.id = r.person_id
      where r.workspace_id = ${ctx.workspace.id} and r.status = 'approved' and r.start_date <= ${to} and r.end_date >= ${from} order by r.start_date, lower(p.name)`;
    return { from, to, off: rows.map((r) => ({ personId: String(r.person_id), name: String(r.name), startDate: day(r.start_date), endDate: day(r.end_date) })) };
  });
}

async function thisWeek(ctx: ModuleContext): Promise<[string, string]> {
  const mon = startOfWeek(await today(ctx), 1);
  return [mon, addDays(mon, 6)];
}

const whoIsOffTool: AgentTool = {
  id: "erp.who_is_off",
  description: "List who is off (approved time off) this week, or between from and to (YYYY-MM-DD).",
  inputSchema: { type: "object", properties: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } } },
  permission: PERM.peopleView,
  destructive: false,
  run: async (input, ctx) => {
    const i = (input ?? {}) as { from?: unknown; to?: unknown };
    const [mon, sun] = await thisWeek(ctx);
    return whoIsOff(ctx, isDay(i.from) ? i.from : mon, isDay(i.to) ? i.to : sun);
  },
};

export const people: Area = {
  id: "people",
  pages: {
    people: directoryPage,
    "people/new": personFormPage,
    "people/time-off": timeOffPage,
    "people/time-off/policies": policiesPage,
    "people/timesheets": timesheetsPage,
    "people/me/payslips": myPayslipsPage,
    payroll: payrollPage,
    "payroll/new": newRunPage,
  },
  ops: PEOPLE_OPS,
  reads: {
    /** GET people?status=active|former|all&q=  ·  people/<id>  ·  people/me */
    people: async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.peopleView);
      const manage = ctx.can(PERM.peopleManage);
      const now = await today(ctx);
      return tx(ctx, async (sql) => {
        const all = await listPeople(sql, ctx, { status: "all", today: now });
        const names = new Map(all.map((p) => [p.id, p.name]));
        const view = (p: (typeof all)[number]) => {
          const mgr = p.managerId ? (names.get(p.managerId) ?? null) : null;
          return manage ? fullPerson(p, mgr) : publicPerson(p, mgr);
        };
        if (rest[0] === "me") {
          const me = await myPerson(sql, ctx);
          return { person: me ? { ...publicPerson(me), balances: (await balancesFor(sql, ctx, me, now)).map((b) => ({ policyId: b.policy.id, policy: b.policy.name, ...b.balance })) } : null };
        }
        if (rest[0]) return { person: view(await getPerson(sql, ctx, rest[0])) };
        const s = query.get("status");
        const status = s === "former" || s === "all" ? s : "active";
        return { people: (await listPeople(sql, ctx, { status, q: query.get("q"), today: now })).map(view) };
      });
    },
    /** GET people/time-off (mine + balances) · ?view=approve (queue) · ?view=off&from=&to= · ?view=policies */
    "people/time-off": async ({ ctx, query }) => {
      const v = query.get("view");
      if (v === "off") {
        const [mon, sun] = await thisWeek(ctx);
        const f = query.get("from");
        const t = query.get("to");
        return whoIsOff(ctx, isDay(f) ? f : mon, isDay(t) ? t : sun);
      }
      if (v === "approve") return tx(ctx, async (sql) => ({ queue: (await timeOffQueue(sql, ctx)).map((q) => ({ ...q.req, personName: q.personName, policy: q.policyName, canDecide: !q.selfBlocked })) }));
      if (v === "policies") {
        ctx.requirePermission(PERM.peopleView);
        return tx(ctx, async (sql) => ({ policies: await listPolicies(sql, ctx) }));
      }
      ctx.requirePermission(PERM.timeoffRequest);
      const now = await today(ctx);
      return tx(ctx, async (sql) => {
        const me = await myPerson(sql, ctx);
        if (!me) return { person: null, balances: [], requests: [] };
        return {
          person: { id: me.id, name: me.name },
          balances: (await balancesFor(sql, ctx, me, now)).map((b) => ({ policyId: b.policy.id, policy: b.policy.name, ...b.balance })),
          requests: await timeOffFor(sql, ctx, me.id),
        };
      });
    },
    /** GET people/timesheets (mine) · ?week=YYYY-MM-DD · ?view=approve · ?view=billable */
    "people/timesheets": async ({ ctx, query }) => {
      const v = query.get("view");
      if (v === "approve") return tx(ctx, async (sql) => ({ queue: (await timesheetQueue(sql, ctx)).map((q) => ({ ...q.sheet, personName: q.personName, entries: q.entries, canDecide: !q.selfBlocked })) }));
      if (v === "billable") {
        if (!ctx.can(PERM.invoiceView)) ctx.requirePermission(PERM.timesheetApprove);
        return tx(ctx, async (sql) => ({ customers: await unbilledByCustomer(sql, ctx) }));
      }
      ctx.requirePermission(PERM.timesheetSubmit);
      return tx(ctx, async (sql) => {
        const me = await myPerson(sql, ctx);
        if (!me) return { person: null, timesheets: [] };
        const person = { id: me.id, name: me.name };
        const week = query.get("week");
        if (isDay(week)) {
          const [s] = await sql`select * from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and person_id = ${me.id} and week_start = ${startOfWeek(week, 1)}`;
          if (!s) return { person, timesheet: null, entries: [] };
          const entries = await entriesFor(sql, ctx, String(s.id));
          return { person, timesheet: toTimesheet(s), entries, totals: timesheetTotals(entries) };
        }
        const rows = await sql`select t.*, coalesce(sum(e.hours), 0) as hours from one_erp.timesheets t left join one_erp.timesheet_entries e on e.timesheet_id = t.id
          where t.workspace_id = ${ctx.workspace.id} and t.person_id = ${me.id} group by t.id order by t.week_start desc limit 52`;
        return { person, timesheets: rows.map((r) => ({ ...toTimesheet(r), hours: Number(r.hours) })) };
      });
    },
    /** GET people/me/payslips: your own finalized payslips. */
    "people/me/payslips": async ({ ctx }) => {
      ctx.requirePermission(PERM.peopleView);
      return tx(ctx, async (sql) => {
        const rows = await sql`select s.*, r.number, r.period_start, r.period_end, r.pay_date, r.frequency from one_erp.payslips s join one_erp.payroll_runs r on r.id = s.run_id
          join one_erp.people p on p.id = s.person_id
          where s.workspace_id = ${ctx.workspace.id} and p.principal_id = ${ctx.principal.id} and r.status = 'finalized' order by r.period_end desc limit 120`;
        return {
          payslips: rows.map((r) => {
            const s = toSlip(r);
            const run = toRun({ ...r, id: r.run_id, status: "finalized" });
            return { ...s, number: run.number, periodStart: run.periodStart, periodEnd: run.periodEnd, payDate: run.payDate, pdf: `/api/w/${ctx.workspace.slug}/erp/payslip-pdf/${s.id}` };
          }),
        };
      });
    },
    /** GET payroll (runs) · payroll/<id> (payslips + ledger lines) */
    payroll: async ({ ctx, rest }) => {
      ctx.requirePermission(PERM.payrollView);
      return tx(ctx, async (sql) => {
        if (rest[0]) {
          const run = await getRun(sql, ctx, rest[0]);
          return { run, payslips: await slipsFor(sql, ctx, run.id), ledger: run.entryId ? await entryLines(sql, ctx, run.entryId) : [] };
        }
        const rows = await sql`select * from one_erp.payroll_runs where workspace_id = ${ctx.workspace.id} order by period_end desc, created_at desc limit 200`;
        return { runs: rows.map(toRun) };
      });
    },
  },
  raw: {
    /** GET payslip-pdf/<payslip id>: the person's own finalized payslip, or any for payroll viewers. */
    "payslip-pdf": async (_req, { ctx, rest }) => {
      const sid = rest[0] ?? "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) throw new NotFoundError("Payslip");
      const biz = await ctx.business();
      const { slip, run, jobTitle } = await tx(ctx, async (sql) => {
        const [r] = await sql`select s.*, p.name as person_name, p.principal_id, p.job_title from one_erp.payslips s join one_erp.people p on p.id = s.person_id
          where s.workspace_id = ${ctx.workspace.id} and s.id = ${sid}`;
        if (!r) throw new NotFoundError("Payslip");
        const slip = toSlip(r);
        const run = await getRun(sql, ctx, slip.runId);
        if (!(slip.principalId === ctx.principal.id && run.status === "finalized")) ctx.requirePermission(PERM.payrollView);
        return { slip, run, jobTitle: String(r.job_title ?? "") };
      });
      const c = slip.currency;
      const bytes = renderPdf({
        title: run.status === "finalized" ? "Payslip" : "Payslip (draft)",
        meta: [
          { label: "Payroll", value: run.number ?? "Draft" },
          { label: "Period", value: `${run.periodStart} to ${run.periodEnd}` },
          { label: "Pay date", value: run.payDate },
        ],
        from: [biz.legalName || biz.name, ...(biz.postalAddress ? biz.postalAddress.split("\n") : [])].filter(Boolean),
        to: { heading: "EMPLOYEE", lines: [slip.personName, jobTitle].filter(Boolean) },
        table: {
          columns: [{ header: "Item", width: 3 }, { header: "Amount", align: "right", width: 1 }],
          rows: [[slip.hours !== null ? `Gross pay (${hoursLabel(slip.hours)})` : "Gross pay", money(slip.gross, c)], ...slip.deductions.map((d) => [`Less: ${d.label}`, `-${money(d.amount, c)}`])],
        },
        totals: [{ label: "Net pay", value: money(slip.net, c), bold: true }],
        notes: slip.employerCosts.length ? [`Paid by the employer on top of your pay: ${slip.employerCosts.map((e) => `${e.label} ${money(e.amount, c)}`).join(", ")}.`] : undefined,
        footer: `${biz.name} - payslip for ${slip.personName}`,
      });
      return pdfResponse(bytes, `payslip-${run.number ?? "draft"}-${slip.personName}.pdf`);
    },
  },
  consumes: [on("people-member-removed", "core.member.removed", onMemberRemoved)],
  tools: [
    opTool(
      "timeoff.request",
      PEOPLE_OPS["timeoff.request"]!,
      {
        type: "object",
        properties: {
          startDate: { type: "string", format: "date", description: "First day off" },
          endDate: { type: "string", format: "date", description: "Last day off (default: startDate)" },
          halfDayStart: { type: "boolean" },
          halfDayEnd: { type: "boolean" },
          policyId: { type: "string", description: "Type of time off (default policy if omitted)" },
          note: { type: "string" },
        },
        required: ["startDate"],
      },
      // always for the calling principal's own linked person
      (ctx, input) => {
        const { personId: _drop, ...own } = input;
        void _drop;
        return PEOPLE_OPS["timeoff.request"]!.run(ctx, own);
      },
    ),
    whoIsOffTool,
  ],
  entities: {
    person: async (pid, ctx) => {
      if (!ctx.can(PERM.peopleView)) return null;
      return tx(ctx, async (sql) => {
        const p = await getPerson(sql, ctx, pid).catch(() => null);
        if (!p) return null;
        const fields = [p.jobTitle ? { label: "Title", value: p.jobTitle } : null, p.department ? { label: "Department", value: p.department } : null].filter((x): x is { label: string; value: string } => !!x);
        return { title: p.name, subtitle: [p.jobTitle, p.department].filter(Boolean).join(" · ") || undefined, fields, url: ctx.href("people", p.id), icon: "user" };
      });
    },
  },
  demo: seedPeopleDemo,
};
