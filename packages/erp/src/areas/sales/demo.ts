/** Demo data for the seeded "Northwind Studio" workspace: customers, invoices across statuses, one repeating invoice. */
import type { ModuleContext } from "@one/contract";
import { addDays, addMonths } from "../../domain/dates.ts";
import { systemAccount, systemAccounts } from "../../server/books.ts";
import { ensureParty, insertInvoiceDraft, type LineIn } from "../../server/documents.ts";
import { recordPayment } from "../../server/payments.ts";
import { today } from "../../server/util.ts";
import { attachPaymentLink, indexInvoice, issueInvoice as issueNow } from "./server.ts";

export async function demo(ctx: ModuleContext): Promise<void> {
  const d = await today(ctx);
  const issued: string[] = [];
  await ctx.db.tx(async (sql) => {
    const [has] = await sql`select 1 from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = 'invoice' limit 1`;
    if (has) return;
    const issueInvoice = async (s: typeof sql, c: ModuleContext, id: string) => {
      issued.push(id);
      return issueNow(s, c, id);
    };
    const sales = await systemAccount(sql, ctx, "sales");
    const sys = await systemAccounts(sql, ctx);
    const party = async (name: string, email: string, address: string) =>
      (await ensureParty(sql, ctx, { name, kind: "customer", email, address })).id;
    const harbor = await party("Harbor Coffee Roasters", "accounts@harborcoffee.example.com", "12 Pier Street\nPortland, OR 97209");
    const lumen = await party("Lumen Dental Group", "office@lumendental.example.com", "400 Oak Avenue, Suite 2\nSeattle, WA 98101");
    const fieldhouse = await party("Fieldhouse Athletics", "billing@fieldhouse.example.com", "88 Stadium Road\nBoise, ID 83702");
    const maple = await party("Maple & Rye Bakery", "hello@mapleandrye.example.com", "5 Market Lane\nSpokane, WA 99201");
    const L = (description: string, quantity: number, unitPrice: number): LineIn => ({ description, quantity, unitPrice, accountId: sales });

    const make = async (partyId: string, issueDate: string, lines: LineIn[], reference = "") => {
      const id = await insertInvoiceDraft(sql, ctx, { partyId, issueDate, reference, lines });
      await indexInvoice(sql, ctx, id);
      return id;
    };
    const pay = async (invoiceId: string, partyId: string, day: string, amount: number) =>
      recordPayment(sql, ctx, { direction: "in", partyId, day, amount, currency: (await sql`select currency from one_erp.invoices where id = ${invoiceId} and workspace_id = ${ctx.workspace.id}`)[0]!.currency as string, accountId: sys.bank, method: "bank", reference: "Bank transfer", allocations: [{ docId: invoiceId, amount }] });

    // paid
    const paidId = await make(lumen, addDays(d, -40), [L("Brand refresh: logo and colour system", 1, 240000), L("Appointment cards (1,000)", 1, 18500)], "Brand refresh");
    await issueInvoice(sql, ctx, paidId);
    await pay(paidId, lumen, addDays(d, -20), 258500);
    // overdue
    const overdueId = await make(fieldhouse, addDays(d, -45), [L("Season poster design", 1, 65000), L("Large-format posters (A1)", 40, 1250)], "Spring season");
    await issueInvoice(sql, ctx, overdueId);
    // partly paid
    const partId = await make(harbor, addDays(d, -12), [L("Packaging design: 3 coffee bags", 3, 45000), L("Label printing (5,000)", 1, 62000)]);
    await issueInvoice(sql, ctx, partId);
    await pay(partId, harbor, addDays(d, -3), 100000);
    // issued, not yet due
    const openId = await make(maple, addDays(d, -2), [L("Menu boards design", 1, 48000), L("Menu board printing", 4, 6500)]);
    await issueInvoice(sql, ctx, openId);
    // draft
    await make(fieldhouse, d, [L("Merchandise mock-ups", 6, 9000)], "Fan shop");
    // repeating monthly retainer (template issued last month, next copy next month)
    const retainer = await make(harbor, addDays(d, -25), [L("Monthly social media design retainer", 1, 120000)], "Retainer");
    await issueInvoice(sql, ctx, retainer);
    await pay(retainer, harbor, addDays(d, -10), 120000);
    const start = addMonths(addDays(d, -25), 1);
    await sql`insert into one_erp.recurring_invoices (workspace_id, template_invoice_id, interval, interval_count, start_date, next_date, auto_issue, auto_send, active)
      values (${ctx.workspace.id}, ${retainer}, 'month', 1, ${start}, ${start}, false, false, true)`;
  });
  for (const id of issued) await attachPaymentLink(ctx, id);
}
