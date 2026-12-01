/**
 * Demo data for Northwind Studio (design + print): 3 suppliers, 8 expenses (paid receipts, unpaid bills, one
 * waiting for approval, one draft), ~15 imported lines on the main bank account (some match demo invoices/expenses)
 * and one bank rule. Idempotent: skips when the demo suppliers' expenses exist. Runs after the sales demo.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { getBooks, systemAccounts } from "../../server/books.ts";
import { ensureParty, insertExpenseDraft } from "../../server/documents.ts";
import { n, today, tx } from "../../server/util.ts";
import { addDays, type IsoDay } from "../../domain/dates.ts";
import { dedupe, importCsv } from "../../domain/bankImport.ts";
import { getExpense, payExpense, postExpense, submitExpense } from "./server.ts";

const MARK = "NW-DEMO";

async function acct(sql: Sql, ctx: ModuleContext, code: string): Promise<string> {
  const [r] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and code = ${code}`;
  if (!r) throw new Error(`demo: account ${code} missing`);
  return String(r.id);
}

export async function purchasesDemo(ctx: ModuleContext): Promise<void> {
  await tx(ctx, async (sql) => {
    const [done] = await sql`select 1 from one_erp.expenses where workspace_id = ${ctx.workspace.id} and reference like ${MARK + "%"} limit 1`;
    if (done) return;
    const books = await getBooks(sql, ctx);
    const t = await today(ctx);
    const sys = await systemAccounts(sql, ctx);
    const d = (k: number): IsoDay => addDays(t, k);
    const paper = await ensureParty(sql, ctx, { name: "Paper & Ink Supply Co", kind: "supplier", email: "orders@paperink.example.com" });
    const cloud = await ensureParty(sql, ctx, { name: "Cloudworks Software", kind: "supplier", email: "billing@cloudworks.example.com" });
    const harbor = await ensureParty(sql, ctx, { name: "Harbor Properties", kind: "supplier", email: "rent@harbor.example.com" });
    await sql`update one_erp.parties set payment_terms_days = 14 where workspace_id = ${ctx.workspace.id} and id = ${harbor.id}`;
    const office = await acct(sql, ctx, "6500"), software = await acct(sql, ctx, "6200"), rent = await acct(sql, ctx, "6100");
    const meals = await acct(sql, ctx, "6450"), travel = await acct(sql, ctx, "6400"), cogs = await acct(sql, ctx, "5000");
    let k = 0;
    const add = async (o: { party: string; day: IsoDay; due?: IsoDay; desc: string; cents: number; account: string; then: "post" | "submit" | "draft" | "pay" }) => {
      k++;
      const id = await insertExpenseDraft(sql, ctx, {
        partyId: o.party, day: o.day, dueDate: o.due ?? null, paidFromAccountId: o.due ? null : sys.bank, description: o.desc, reference: `${MARK}-${k}`,
        lines: [{ description: o.desc, quantity: 1, unitPrice: o.cents, accountId: o.account, taxRateId: null }], pricesIncludeTax: true,
      });
      if (o.then === "submit") await submitExpense(sql, ctx, id);
      if (o.then === "post" || o.then === "pay") await postExpense(sql, ctx, id);
      if (o.then === "pay") {
        const e = await getExpense(sql, ctx, id);
        await payExpense(sql, ctx, e, { accountId: sys.bank, day: addDays(o.day, 5), amount: e.amountDue, reference: "Rent" });
      }
      return id;
    };
    await add({ party: cloud.id, day: d(-45), desc: "Design suite subscription", cents: 5999, account: software, then: "post" });
    await add({ party: harbor.id, day: d(-35), due: d(-21), desc: "Studio rent", cents: 240000, account: rent, then: "pay" });
    await add({ party: paper.id, day: d(-20), desc: "Printer paper and toner", cents: 18420, account: office, then: "post" });
    await add({ party: cloud.id, day: d(-15), desc: "Design suite subscription", cents: 5999, account: software, then: "post" });
    await add({ party: paper.id, day: d(-17), due: d(-3), desc: "Card stock for client print run", cents: 126000, account: cogs, then: "post" });
    await add({ party: harbor.id, day: d(-4), due: d(10), desc: "Studio rent", cents: 240000, account: rent, then: "post" });
    await add({ party: paper.id, day: d(-2), desc: "Client lunch after print proof", cents: 8640, account: meals, then: "submit" });
    await add({ party: cloud.id, day: d(-1), desc: "Taxi to print shop", cents: 4250, account: travel, then: "draft" });

    // one rule: monthly account fees go to Bank fees
    const fees = await acct(sql, ctx, "6700");
    await sql`insert into one_erp.bank_rules (workspace_id, name, priority, match, action) values (${ctx.workspace.id}, 'Bank fees', 10,
      ${sql.json({ contains: "ACCOUNT FEE", direction: "out" })}, ${sql.json({ accountId: fees, partyId: null, taxRateId: null })})`;

    // a statement on the main bank account; open demo invoices (sales area) get matching deposits
    const [ba] = await sql`select id from one_erp.bank_accounts where workspace_id = ${ctx.workspace.id} and account_id = ${sys.bank}`;
    if (!ba) return;
    const invs = await sql`select number, amount_due, issue_date from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = 'invoice'
      and status in ('issued','partially_paid') and currency = ${books.baseCurrency} order by issue_date limit 3`;
    const amt = (c: number) => (c / 100).toFixed(2);
    const rows: [IsoDay, string, number][] = [
      [d(-45), "CLOUDWORKS SOFTWARE SUBSCRIPTION", -5999],
      [d(-30), "HARBOR PROPERTIES RENT", -240000],
      [d(-29), "MONTHLY ACCOUNT FEE", -1500],
      [d(-20), "PAPER & INK SUPPLY CO", -18420],
      [d(-15), "CLOUDWORKS SOFTWARE SUBSCRIPTION", -5999],
      [d(-12), "COFFEE CORNER", -475],
      [d(-10), "STRIPE PAYOUT", 84530],
      [d(-8), "TRANSFER TO SAVINGS", -100000],
      [d(-6), "PRINTWORKS LTD REFUND", 2500],
      [d(-2), "MONTHLY ACCOUNT FEE", -1500],
      [d(-1), "PARKING METER", -650],
      ...invs.map((r, i): [IsoDay, string, number] => [addDays(t, -3 + i), `DEPOSIT ${r.number ?? ""}`.trim(), n(r.amount_due)]),
    ];
    while (rows.length < 15) rows.push([d(-25 - rows.length), "CARD PAYMENT RECEIVED", 12000 + rows.length * 1000]);
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    let bal = 1250000;
    const csv = ["Date,Description,Amount,Balance", ...rows.map(([day, desc, c]) => `${day},"${desc}",${amt(c)},${amt((bal += c))}`)].join("\n");
    const res = importCsv(csv, { hasHeader: true, dateColumn: 0, descriptionColumns: [1], amountColumn: 2, balanceColumn: 3, dateFormat: "YYYY-MM-DD" }, books.baseCurrency, String(ba.id));
    const existing = await sql`select external_hash from one_erp.bank_lines where workspace_id = ${ctx.workspace.id} and bank_account_id = ${ba.id}`;
    const { fresh } = dedupe(res.lines, new Set(existing.map((r) => String(r.external_hash))));
    const [imp] = await sql`insert into one_erp.bank_imports (workspace_id, bank_account_id, file_name, line_count) values (${ctx.workspace.id}, ${ba.id}, 'demo-statement.csv', ${fresh.length}) returning id`;
    for (const l of fresh)
      await sql`insert into one_erp.bank_lines (workspace_id, bank_account_id, import_id, day, description, reference, amount, balance, external_hash)
        values (${ctx.workspace.id}, ${ba.id}, ${imp!.id}, ${l.date}, ${l.description}, '', ${l.amount}, ${l.balance ?? null}, ${l.externalHash}) on conflict do nothing`;
    await sql`update one_erp.bank_accounts set csv_mapping = ${sql.json({ hasHeader: true, dateColumn: 0, descriptionColumns: [1], amountColumn: 2, balanceColumn: 3, dateFormat: "YYYY-MM-DD" })}
      where workspace_id = ${ctx.workspace.id} and id = ${ba.id}`;
    await ctx.events.publish("erp.bank.imported", { bankAccountId: String(ba.id), importId: String(imp!.id), lines: fresh.length });
  });
}
