/** CSV downloads for every report: GET /api/w/<ws>/erp/export/<report>?period|from|to|asOf|compare */
import type { ModuleContext } from "@one/contract";
import type { RawApiFn } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { tx } from "../../server/util.ts";
import { agingReport, balanceSheetReport, cashFlowReport, journalReport, ledgerReport, pnlReport, taxReport, trialBalanceReport, sourceLabel, type AmountRow, type Q } from "./data.ts";
import { CsvAmount, csvFileName, toCsv, type CsvValue } from "./csv.ts";

type Row = (CsvValue | CsvAmount)[];

async function build(ctx: ModuleContext, report: string, rest: string[], q: Q): Promise<{ rows: Row[]; from: string | null; to: string }> {
  return tx(ctx, async (sql) => {
    switch (report) {
      case "profit-and-loss": {
        const r = await pnlReport(sql, ctx, q);
        const cmp = !!r.previousPeriod;
        const A = (m: number) => new CsvAmount(m, r.currency);
        const head: Row = ["Section", "Code", "Account", `Amount (${r.currency})`, ...(cmp ? ["Previous period", "Change %"] : [])];
        const out: Row[] = [head];
        const sec = (name: string, s: { rows: AmountRow[]; total: { amount: number; previous?: number; change?: number | null } }) => {
          for (const x of s.rows) out.push([name, x.account.code, x.account.name, A(x.amount), ...(cmp ? [A(x.previous ?? 0), x.change ?? ""] : [])]);
          out.push([name, "", `Total ${name.toLowerCase()}`, A(s.total.amount), ...(cmp ? [A(s.total.previous ?? 0), s.total.change ?? ""] : [])]);
        };
        sec("Income", r.income);
        sec("Cost of sales", r.costOfSales);
        out.push(["", "", "Gross profit", A(r.grossProfit.amount), ...(cmp ? [A(r.grossProfit.previous ?? 0), r.grossProfit.change ?? ""] : [])]);
        sec("Expenses", r.expenses);
        out.push(["", "", "Net profit", A(r.netProfit.amount), ...(cmp ? [A(r.netProfit.previous ?? 0), r.netProfit.change ?? ""] : [])]);
        return { rows: out, from: r.period.from, to: r.period.to };
      }
      case "balance-sheet": {
        const r = await balanceSheetReport(sql, ctx, q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        const out: Row[] = [["Section", "Code", "Account", `Balance (${r.currency})`]];
        for (const [name, s] of [["Assets", r.assets], ["Liabilities", r.liabilities], ["Equity", r.equity]] as const) {
          for (const x of s.rows) out.push([name, x.account.code, x.account.name, A(x.amount)]);
          if (name === "Equity") {
            out.push([name, "", "Profit from earlier years", A(r.retainedEarnings)]);
            out.push([name, "", "Profit this year", A(r.currentYearEarnings)]);
            out.push([name, "", "Total equity", A(r.totalEquity)]);
          } else out.push([name, "", `Total ${name.toLowerCase()}`, A(s.total)]);
        }
        out.push(["", "", "Liabilities + equity", A(r.liabilitiesAndEquity)]);
        return { rows: out, from: null, to: r.asOf };
      }
      case "cash-flow": {
        const r = await cashFlowReport(sql, ctx, q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        return { rows: [["Line", `Amount (${r.currency})`], ["Cash at the start", A(r.opening)], ["Day-to-day business", A(r.operating)], ["Buying or selling equipment", A(r.investing)], ["Loans and the owner", A(r.financing)], ["Net change in cash", A(r.net)], ["Cash at the end", A(r.closing)]], from: r.period.from, to: r.period.to };
      }
      case "trial-balance": {
        const r = await trialBalanceReport(sql, ctx, q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        return { rows: [["Code", "Account", "Debit", "Credit"], ...r.rows.map((x) => [x.account.code, x.account.name, A(x.debit), A(x.credit)] as Row), ["", "Total", A(r.totalDebit), A(r.totalCredit)]], from: null, to: r.asOf };
      }
      case "aging": {
        const r = await agingReport(sql, ctx, q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        const out: Row[] = [["Type", "Name", ...r.buckets, "Total"]];
        for (const [name, t] of [["Customer owes", r.receivables], ["You owe supplier", r.payables]] as const) {
          for (const x of t.rows) out.push([name, x.party, ...r.buckets.map((b) => A(x.buckets[b])), A(x.total)]);
          out.push([name, "Total", ...r.buckets.map((b) => A(t.totals[b])), A(t.total)]);
        }
        return { rows: out, from: null, to: r.asOf };
      }
      case "tax": {
        const r = await taxReport(sql, ctx, q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        return { rows: [["Tax", "Rate %", "Sales", "Collected", "Purchases", "Paid", "Net"], ...r.rows.map((x) => [x.name, x.ratePercent ?? "", A(x.salesBase), A(x.collected), A(x.purchasesBase), A(x.paid), A(x.net)] as Row), ["Total", "", "", A(r.collected), "", A(r.paid), A(r.net)]], from: r.period.from, to: r.period.to };
      }
      case "journal": {
        const r = await journalReport(sql, ctx, q);
        // one row per line, so the export can be re-imported or audited
        const ids = r.entries.map((e) => e.id);
        const lines = ids.length ? await sql`select l.entry_id, a.code, a.name, l.debit, l.credit, l.memo from one_erp.journal_lines l join one_erp.accounts a on a.id = l.account_id
          where l.workspace_id = ${ctx.workspace.id} and l.entry_id = any(${ids}::uuid[]) order by l.debit desc` : [];
        const byEntry = new Map<string, typeof lines>();
        for (const l of lines) byEntry.set(String(l.entry_id), [...(byEntry.get(String(l.entry_id)) ?? []), l] as typeof lines);
        const out: Row[] = [["Entry", "Date", "Type", "Description", "Code", "Account", "Debit", "Credit", "Note"]];
        for (const e of [...r.entries].reverse())
          for (const l of byEntry.get(e.id) ?? []) out.push([e.number, e.date, sourceLabel(e.source), e.memo, String(l.code), String(l.name), new CsvAmount(Number(l.debit), r.currency), new CsvAmount(Number(l.credit), r.currency), String(l.memo ?? "")]);
        return { rows: out, from: r.period.from, to: r.period.to };
      }
      case "accounts": {
        const r = await ledgerReport(sql, ctx, rest[0] ?? "", q);
        const A = (m: number) => new CsvAmount(m, r.currency);
        return {
          rows: [["Date", "Entry", "Description", "Debit", "Credit", "Balance"], [r.period.from, "", "Balance at the start", "", "", A(r.opening)], ...r.lines.map((l) => [l.date, l.number, [l.description, l.party].filter(Boolean).join(" - "), A(l.debit), A(l.credit), A(l.balance)] as Row)],
          from: r.period.from,
          to: r.period.to,
        };
      }
      default:
        throw new Error("unknown report");
    }
  });
}

function handler(report: string): RawApiFn {
  return async (req, { ctx, rest }) => {
    ctx.requirePermission(PERM.financeView);
    if (req.method !== "GET") return Response.json({ error: "Use GET" }, { status: 405 });
    const q = new URL(req.url).searchParams;
    const { rows, from, to } = await build(ctx, report, rest, q);
    const name = report === "accounts" ? `account-${rest[0] ?? ""}` : report;
    return new Response(toCsv(rows), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${csvFileName(name, from, to)}"`, "cache-control": "no-store" },
    });
  };
}

export const raw: Record<string, RawApiFn> = Object.fromEntries(
  ["profit-and-loss", "balance-sheet", "cash-flow", "trial-balance", "aging", "tax", "journal", "accounts"].map((r) => [`export/${r}`, handler(r)]),
);
