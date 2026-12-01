/** Demo data for the people area (Northwind Studio). Idempotent: skips when any person exists. */
import type { ModuleContext } from "@one/contract";
import { today, tx } from "../../server/util.ts";
import { getBooks } from "../../server/books.ts";
import { addDays, addMonths, daysInMonth, startOfWeek } from "../../domain/dates.ts";
import { requestedDays } from "../../domain/people.ts";
import { PEOPLE_OPS } from "./ops.ts";

export async function seedPeopleDemo(ctx: ModuleContext): Promise<void> {
  const now = await today(ctx);
  const members = await ctx.members();
  const byEmail = (e: string) => members.find((m) => m.principal.email?.toLowerCase() === e)?.principal.id ?? null;
  const ownerId = byEmail("demo-owner@example.com");
  const memberId = byEmail("demo-member@example.com");
  // the two people who sign in are the workspace's own members (same name and email); everyone else has no login
  const who = (id: string | null, name: string, email: string) => {
    const m = id ? members.find((x) => x.principal.id === id)?.principal : undefined;
    return { name: m?.name ?? name, email: m?.email ?? email };
  };

  const created = await tx(ctx, async (sql) => {
    const [exists] = await sql`select 1 from one_erp.people where workspace_id = ${ctx.workspace.id} limit 1`;
    if (exists) return false;
    const ccy = (await getBooks(sql, ctx)).baseCurrency;
    const add = async (p: Record<string, unknown>) => {
      const [r] = await sql`insert into one_erp.people ${sql({ workspace_id: ctx.workspace.id, pay_currency: ccy, pay_frequency: "monthly", ...p })} returning id`;
      return String(r!.id);
    };
    const tax = sql.json([{ label: "Income tax", bps: 1500 }] as never);
    const pension = sql.json([{ label: "Pension", bps: 400 }] as never);
    const maya = await add({ ...who(ownerId, "Dana Whitfield", "dana@northwind.example.com"), job_title: "Founder & Creative Director", department: "Studio", principal_id: ownerId, start_date: "2022-02-01", pay_type: "salary", pay_rate: 9_600_000, deductions: tax, employer_costs: pension });
    const leo = await add({ ...who(memberId, "Sam Okafor", "sam@northwind.example.com"), job_title: "Senior Designer", department: "Design", manager_id: maya, principal_id: memberId, start_date: "2023-04-03", pay_type: "salary", pay_rate: 6_200_000, hourly_bill_rate: 9_500, deductions: tax, employer_costs: pension });
    const priya = await add({ name: "Priya Nair", email: "priya@northwind.example.com", job_title: "Print Production Lead", department: "Print", manager_id: maya, start_date: "2023-09-11", pay_type: "salary", pay_rate: 5_800_000, deductions: tax, employer_costs: pension });
    const sam = await add({ name: "Theo Ramos", email: "theo@northwind.example.com", job_title: "Junior Designer", department: "Design", manager_id: leo, start_date: "2025-06-02", pay_type: "hourly", pay_rate: 2_800, hourly_bill_rate: 6_500, deductions: tax });
    await add({ name: "Ava Brooks", email: "ava@northwind.example.com", job_title: "Studio Coordinator", department: "Operations", manager_id: maya, employment_type: "part_time", start_date: "2024-01-15", pay_type: "hourly", pay_rate: 2_400 });
    await add({ name: "Tom Fischer", job_title: "Press Operator", department: "Print", manager_id: priya, start_date: "2021-05-01", end_date: "2026-06-30", archived_at: new Date("2026-07-01T00:00:00Z"), pay_type: "salary", pay_rate: 5_000_000 });

    const [pol] = await sql`select id from one_erp.timeoff_policies where workspace_id = ${ctx.workspace.id} and is_default limit 1`;
    if (pol) {
      const reqs: [string, string, string, string][] = [
        [leo, addDays(startOfWeek(now, 1), 14), addDays(startOfWeek(now, 1), 16), "approved"],
        [priya, addDays(startOfWeek(now, 1), 21), addDays(startOfWeek(now, 1), 22), "pending"],
        [sam, addDays(startOfWeek(now, 1), -10), addDays(startOfWeek(now, 1), -10), "approved"],
      ];
      for (const [pid, s, e, status] of reqs) {
        if (s.slice(0, 4) !== now.slice(0, 4)) continue;
        await sql`insert into one_erp.timeoff_requests (workspace_id, person_id, policy_id, start_date, end_date, days, status, note, decided_at)
          values (${ctx.workspace.id}, ${pid}, ${pol.id}, ${s}, ${e}, ${requestedDays({ startDate: s, endDate: e })}, ${status}, ${status === "pending" ? "Family visit" : ""}, ${status === "approved" ? new Date() : null})`;
      }
    }

    // two approved timesheets last week, billable to a demo customer when one exists
    const [cust] = await sql`select id from one_erp.parties where workspace_id = ${ctx.workspace.id} and kind in ('customer','both') and archived_at is null order by created_at limit 1`;
    const week = addDays(startOfWeek(now, 1), -7);
    for (const [pid, h] of [[leo, 7.5], [sam, 8]] as const) {
      const [t] = await sql`insert into one_erp.timesheets (workspace_id, person_id, week_start, status, submitted_at, decided_at)
        values (${ctx.workspace.id}, ${pid}, ${week}, 'approved', now(), now()) returning id`;
      for (let d = 0; d < 5; d++) {
        const billable = !!cust && d < 3;
        await sql`insert into one_erp.timesheet_entries (workspace_id, timesheet_id, day, hours, billable, party_id, description)
          values (${ctx.workspace.id}, ${t!.id}, ${addDays(week, d)}, ${h}, ${billable}, ${billable ? cust!.id : null}, ${billable ? "Brand refresh: layouts" : "Studio work"})`;
      }
    }
    return true;
  });
  if (!created) return;

  // one finalized payroll run for last month (monthly schedule)
  const first = `${now.slice(0, 7)}-01`;
  const start = addMonths(first, -1);
  const [y, m] = start.split("-").map(Number) as [number, number];
  const end = `${start.slice(0, 8)}${String(daysInMonth(y, m)).padStart(2, "0")}`;
  try {
    const r = await PEOPLE_OPS["payroll.create"]!.run(ctx, { periodStart: start, periodEnd: end, payDate: end, frequency: "monthly" });
    if (r.id) await PEOPLE_OPS["payroll.finalize"]!.run(ctx, { id: r.id });
  } catch (e) {
    console.error("[erp demo people payroll]", e);
  }
}
