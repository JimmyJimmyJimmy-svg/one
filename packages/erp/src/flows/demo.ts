/**
 * Demo activity for Business health (contract 1.3.0): real records taken through real loops with the normal server
 * functions (so books, numbers and payments stay right), their moves dated with datedMoves (migration 0004 move_clock).
 * Core scores the CURRENT 7 days against the 4 weeks before, so there are two batches, each with its own marker:
 *   history   (days -30..-6)  the usual weeks
 *   this week (days -6..-1)   every part visible now
 * Per flow part:
 *   forward work   invoices draft -> awaiting payment -> paid; timesheets approved first time; an expense approved, paid
 *   going round    invoices sent again; payments that bounced (paid -> awaiting payment -> paid); an expense sent back
 *                  and resubmitted; timesheets sent back and redone; time-off requests handed to another approver and back
 *   slipping away  voided invoices; declined and cancelled time off; stalled: a draft invoice untouched for 3 weeks, an
 *                  expense waiting 6 days for approval, a handed-around time-off request waiting 9 days
 * Idempotent per batch. Runs after the other ERP demos (needs their customers and people). Note: a week after seeding
 * the current week is quiet again unless the demo is topped up.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { addDays, startOfWeek, type IsoDay } from "../domain/dates.ts";
import { systemAccount, systemAccounts } from "../server/books.ts";
import { ensureParty, insertExpenseDraft, insertInvoiceDraft, type LineIn } from "../server/documents.ts";
import { recordPayment, voidPayment } from "../server/payments.ts";
import { today, tx } from "../server/util.ts";
import { indexInvoice, issueInvoice, voidInvoice } from "../areas/sales/server.ts";
import { approveExpense, getExpense, indexExpense, payExpense, rejectExpense, submitExpense } from "../areas/purchases/server.ts";
import { datedMoves } from "../records/shared.ts";

const MARK_HISTORY = "Window graphics";
const MARK_WEEK = "Menu reprint";

type Kit = Awaited<ReturnType<typeof kit>>;

async function kit(sql: Sql, ctx: ModuleContext, t: IsoDay, memberId: string | null) {
  const ws = ctx.workspace.id;
  const d = (k: number): IsoDay => addDays(t, k);
  const stamp = (day: number, hour: number) => `${d(day)}T${String(hour).padStart(2, "0")}:00:00Z`;
  /** Date the next moves (the hour keeps same-day moves in order). */
  const at = async (day: number, hour = 10) => { await datedMoves(sql, ctx, stamp(day, hour)); };
  const sys = await systemAccounts(sql, ctx);
  const sales = await systemAccount(sql, ctx, "sales");
  const customer = async (name: string) => (await ensureParty(sql, ctx, { name, kind: "customer" })).id;
  const C = {
    maple: await customer("Maple & Rye Bakery"), lumen: await customer("Lumen Dental Group"),
    fieldhouse: await customer("Fieldhouse Athletics"), harbor: await customer("Harbor Coffee Roasters"),
  };
  const L = (description: string, quantity: number, unitPrice: number): LineIn => ({ description, quantity, unitPrice, accountId: sales });
  const draft = async (party: string, day: number, reference: string, lines: LineIn[]) => {
    await at(day, 9);
    const id = await insertInvoiceDraft(sql, ctx, { partyId: party, issueDate: d(day), reference, lines });
    await indexInvoice(sql, ctx, id);
    return id;
  };
  const issue = async (id: string, day: number) => {
    await at(day, 11);
    await issueInvoice(sql, ctx, id);
    await sql`update one_erp.invoices set sent_at = ${`${d(day)}T11:05:00Z`} where workspace_id = ${ws} and id = ${id}`; // first send: no move
  };
  /** Sent again by a person (no email from the demo). */
  const sendAgain = async (id: string, day: number) => {
    await at(day, 15);
    await sql`update one_erp.invoices set sent_at = ${stamp(day, 15)} where workspace_id = ${ws} and id = ${id}`;
  };
  const pay = async (id: string, party: string, day: number, amount?: number, quiet = false) => {
    await at(day, 14);
    const [inv] = await sql`select currency, amount_due from one_erp.invoices where workspace_id = ${ws} and id = ${id}`;
    const amt = amount ?? Number(inv!.amount_due);
    return recordPayment(sql, ctx, { direction: "in", partyId: party, day: d(day), amount: amt, currency: String(inv!.currency), accountId: sys.bank, method: "bank", reference: "Bank transfer", allocations: [{ docId: id, amount: amt }], quiet });
  };
  const bounce = async (paymentId: string, day: number) => { await at(day, 16); await voidPayment(sql, ctx, paymentId, d(day)); };
  const cancel = async (id: string, day: number) => { await at(day, 12); await voidInvoice(sql, ctx, id); };

  const paper = await ensureParty(sql, ctx, { name: "Paper & Ink Supply Co", kind: "supplier" });
  const [cogs] = await sql`select id from one_erp.accounts where workspace_id = ${ws} and code = '5000'`;
  /** A teammate's bill (someone else approves it). */
  const expense = async (day: number, desc: string, cents: number, dueIn: number) => {
    await at(day, 9);
    const id = await insertExpenseDraft(sql, ctx, {
      partyId: paper.id, day: d(day), dueDate: d(day + dueIn), description: desc, reference: "",
      lines: [{ description: desc, quantity: 1, unitPrice: cents, accountId: cogs ? String(cogs.id) : sales, taxRateId: null }], pricesIncludeTax: true,
    });
    if (memberId) await sql`update one_erp.expenses set submitted_by = ${memberId} where workspace_id = ${ws} and id = ${id}`;
    return id;
  };
  const submit = async (id: string, day: number) => { await at(day, 10); await submitExpense(sql, ctx, id); await indexExpense(sql, ctx, id); };
  const sendBack = async (id: string, day: number, reason: string) => {
    await at(day, 10); await rejectExpense(sql, ctx, id, reason);
    await at(day, 17); await sql`update one_erp.expenses set status = 'draft' where workspace_id = ${ws} and id = ${id}`; // reopened to fix
  };
  /** Approve (+ pay on payDay). Skipped where the only person would approve their own expense. */
  const approve = async (id: string, day: number, payDay?: number) => {
    await sql`savepoint flows_demo_approve`;
    try {
      await at(day, 10);
      await approveExpense(sql, ctx, id);
      if (payDay !== undefined) {
        await at(payDay, 10);
        const e = await getExpense(sql, ctx, id);
        await payExpense(sql, ctx, e, { accountId: sys.bank, day: d(payDay), amount: e.amountDue, reference: "Bank transfer" });
      }
      await sql`release savepoint flows_demo_approve`;
    } catch (err) {
      await sql`rollback to savepoint flows_demo_approve`;
      console.warn("[erp flows demo] expense approval skipped:", (err as Error).message);
    }
  };

  // the people demo's cast, by role (names of the two who sign in follow the workspace's members)
  const people = await sql`select id, job_title, manager_id from one_erp.people where workspace_id = ${ws} and archived_at is null
    and job_title in ('Founder & Creative Director','Senior Designer','Print Production Lead','Junior Designer')`;
  const P = new Map(people.map((p) => [String(p.job_title), { id: String(p.id), managerId: p.manager_id ? String(p.manager_id) : null }]));
  const [pol] = await sql`select id from one_erp.timeoff_policies where workspace_id = ${ws} and is_default limit 1`;
  // founder = the owner, lead = the member (approves the junior's requests)
  const team = { maya: P.get("Founder & Creative Director"), leo: P.get("Senior Designer"), priya: P.get("Print Production Lead"), sam: P.get("Junior Designer") };
  const request = async (personId: string, day: number, start: IsoDay, end: IsoDay, days: number, note: string) => {
    await at(day, 9);
    const [r] = await sql`insert into one_erp.timeoff_requests (workspace_id, person_id, policy_id, start_date, end_date, days, note)
      values (${ws}, ${personId}, ${pol!.id}, ${start}, ${end}, ${days}, ${note}) returning id`;
    return String(r!.id);
  };
  const decide = async (id: string, day: number, status: string, note = "") => {
    await at(day, 13);
    await sql`update one_erp.timeoff_requests set status = ${status}, decided_at = ${stamp(day, 13)}, decision_note = ${note} where workspace_id = ${ws} and id = ${id}`;
  };
  /** Change who approves a person's requests (their manager): their waiting requests are handed over. */
  const manager = async (personId: string, managerId: string, day: number) => {
    await at(day, 9);
    await sql`update one_erp.people set manager_id = ${managerId} where workspace_id = ${ws} and id = ${personId}`;
  };
  /** A timesheet with a normal week of hours; null when that week already has one. */
  const sheet = async (personId: string, week: IsoDay, day: number, hours: number, what: string) => {
    await at(day, 9);
    const [s] = await sql`insert into one_erp.timesheets (workspace_id, person_id, week_start) values (${ws}, ${personId}, ${week})
      on conflict (workspace_id, person_id, week_start) do nothing returning id`;
    if (!s) return null;
    for (let i = 0; i < 5; i++)
      await sql`insert into one_erp.timesheet_entries (workspace_id, timesheet_id, day, hours, billable, description) values (${ws}, ${s.id}, ${addDays(week, i)}, ${hours}, false, ${what})`;
    return String(s.id);
  };
  const sheetTo = async (id: string, day: number, status: string, note = "") => {
    await at(day, 16);
    if (status === "submitted") await sql`update one_erp.timesheets set status = 'submitted', submitted_at = ${stamp(day, 16)} where workspace_id = ${ws} and id = ${id}`;
    else await sql`update one_erp.timesheets set status = ${status}, decided_at = ${stamp(day, 16)}, decision_note = ${note} where workspace_id = ${ws} and id = ${id}`;
  };
  return { ws, d, C, L, draft, issue, sendAgain, pay, bounce, cancel, expense, submit, sendBack, approve, team, hasPeople: !!pol && Object.values(team).every(Boolean), request, decide, manager, sheet, sheetTo, week: startOfWeek(t, 1) };
}

async function history(k: Kit) {
  const { C, L, team } = k;
  const a = await k.draft(C.maple, -30, MARK_HISTORY, [L("Shop window graphics", 1, 72000)]);
  await k.issue(a, -28);
  await k.pay(a, C.maple, -14);
  const b = await k.draft(C.lumen, -26, "Event banners", [L("Roll-up banners", 3, 18000), L("Banner design", 1, 35000)]);
  await k.issue(b, -25);
  await k.sendAgain(b, -15);
  await k.sendAgain(b, -8);
  await k.pay(b, C.lumen, -5, 40000);
  const c = await k.draft(C.fieldhouse, -24, "Trade show booth", [L("Booth graphics and print", 1, 156000)]);
  await k.issue(c, -23);
  await k.bounce((await k.pay(c, C.fieldhouse, -12, undefined, true)).paymentId, -10); // quiet: it bounces
  await k.pay(c, C.fieldhouse, -4);
  const v = await k.draft(C.harbor, -22, "Catalogue proofs", [L("Catalogue proof prints", 20, 1500)]);
  await k.issue(v, -21);
  await k.cancel(v, -18);
  await k.draft(C.harbor, -20, "Loyalty card redesign", [L("Loyalty card design", 1, 42000)]); // stalled draft

  const e1 = await k.expense(-19, "Foil stamping for client run", 64000, 14);
  await k.submit(e1, -19);
  await k.sendBack(e1, -18, "Please attach the supplier's invoice");
  await k.submit(e1, -17);
  await k.approve(e1, -16, -9);
  const e2 = await k.expense(-6, "Laminating film", 23800, 14);
  await k.submit(e2, -6); // left waiting: stalls after 3 days

  if (!k.hasPeople) return;
  const { maya, leo, priya, sam } = team as { [K in keyof typeof team]: NonNullable<(typeof team)[K]> };
  await k.request(sam.id, -9, addDays(k.week, 28), addDays(k.week, 29), 2, "Moving house");
  await k.manager(sam.id, maya.id, -7);                       // the lead away: the founder approves
  await k.manager(sam.id, sam.managerId ?? leo.id, -3);       // and back to the lead; still waiting
  const pr = await k.request(priya.id, -16, addDays(k.week, 7), addDays(k.week, 7), 1, "Dentist");
  await k.decide(pr, -15, "approved");
  await k.decide(pr, -6, "cancelled");
  const lr = await k.request(leo.id, -12, addDays(k.week, 2), addDays(k.week, 4), 3, "Long weekend");
  await k.decide(lr, -11, "rejected", "Print deadline that week, can we move it?");
  const w3 = addDays(k.week, -21);
  const s1 = await k.sheet(sam.id, w3, -17, 8, "Studio work");
  if (s1) { await k.sheetTo(s1, -16, "submitted"); await k.sheetTo(s1, -15, "rejected", "Friday is missing the client hours"); await k.sheetTo(s1, -14, "submitted"); await k.sheetTo(s1, -13, "approved"); }
  const s2 = await k.sheet(leo.id, w3, -17, 7.5, "Design work");
  if (s2) { await k.sheetTo(s2, -16, "submitted"); await k.sheetTo(s2, -15, "approved"); }
}

async function thisWeek(k: Kit) {
  const { C, L, team } = k;
  const a = await k.draft(C.maple, -6, MARK_WEEK, [L("Menu reprint", 2, 14500)]);
  await k.issue(a, -6);
  await k.sendAgain(a, -4);
  await k.sendAgain(a, -2);
  const b = await k.draft(C.lumen, -5, "Signage install", [L("Reception signage", 1, 88000)]);
  await k.issue(b, -5);
  await k.bounce((await k.pay(b, C.lumen, -3, undefined, true)).paymentId, -2); // quiet: it bounces
  await k.pay(b, C.lumen, -1);
  const c = await k.draft(C.fieldhouse, -4, "Brochure fold", [L("Tri-fold brochures", 500, 90)]);
  await k.issue(c, -4);
  await k.cancel(c, -1);
  const f = await k.draft(C.harbor, -3, "Flyer run", [L("A5 flyers", 1000, 25)]);
  await k.issue(f, -3);
  await k.pay(f, C.harbor, -2);

  const e = await k.expense(-5, "Proof paper", 15600, 14);
  await k.submit(e, -5);
  await k.sendBack(e, -4, "Wrong supplier on this one");
  await k.submit(e, -3);
  await k.approve(e, -1);

  if (!k.hasPeople) return;
  const { maya, leo, priya, sam } = team as { [K in keyof typeof team]: NonNullable<(typeof team)[K]> };
  const pq = await k.request(priya.id, -5, addDays(k.week, 14), addDays(k.week, 15), 2, "Conference");
  await k.manager(priya.id, leo.id, -4);                      // the founder travelling: the lead approves
  await k.manager(priya.id, priya.managerId ?? maya.id, -2);  // back to the founder
  await k.decide(pq, -1, "approved");
  const lq = await k.request(leo.id, -5, addDays(k.week, 9), addDays(k.week, 9), 1, "Day off");
  await k.decide(lq, -3, "rejected", "Client presentation that day");
  const w1 = addDays(k.week, -7);
  const s1 = await k.sheet(sam.id, w1, -6, 8, "Studio work");
  if (s1) { await k.sheetTo(s1, -5, "submitted"); await k.sheetTo(s1, -4, "rejected", "Tuesday hours look doubled"); await k.sheetTo(s1, -3, "submitted"); await k.sheetTo(s1, -2, "approved"); }
  const s2 = await k.sheet(leo.id, w1, -6, 7.5, "Design work");
  if (s2) { await k.sheetTo(s2, -5, "submitted"); await k.sheetTo(s2, -4, "approved"); }
}

export async function seedFlowsDemo(ctx: ModuleContext): Promise<boolean> {
  const t = await today(ctx);
  const members = await ctx.members();
  const memberId = members.find((m) => m.principal.email?.toLowerCase() === "demo-member@example.com")?.principal.id ?? null;
  return tx(ctx, async (sql) => {
    const has = async (mark: string) =>
      !!(await sql`select 1 from one_erp.invoices where workspace_id = ${ctx.workspace.id} and reference = ${mark} limit 1`)[0];
    const todo = [!(await has(MARK_HISTORY)) && history, !(await has(MARK_WEEK)) && thisWeek].filter(Boolean) as ((k: Kit) => Promise<void>)[];
    if (!todo.length) return false;
    const k = await kit(sql, ctx, t, memberId);
    for (const run of todo) await run(k);
    await datedMoves(sql, ctx, null);
    return true;
  });
}
