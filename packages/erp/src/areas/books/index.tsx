/** ERP area "books": overview, reports, chart of accounts, journal, settings. See ../../server/area.ts. */
import type { PermissionKey } from "@one/contract";
import type { Area } from "../../server/area.ts";
import { getBooks, listAccounts, listTaxRates, systemAccounts } from "../../server/books.ts";
import { postEntry } from "../../server/ledger.ts";
import { PERM } from "../../server/permissions.ts";
import { NotFoundError, today, tx } from "../../server/util.ts";
import { addDays } from "../../domain/dates.ts";
import { money } from "../../ui/fmt.ts";
import { accountsWithBalances, entryDetail, fxRates, ledgerReport, overviewFor, pnlReport, balanceSheetReport, REPORTS, runReport } from "./data.ts";
import { ops } from "./ops.ts";
import { raw } from "./exports.ts";
import { anomaliesJob } from "./anomalies.ts";
import { overviewPage, overviewWidget } from "./pages/overview.tsx";
import { agingPage, balanceSheetPage, cashFlowPage, journalPage, profitAndLossPage, reportsHub, taxPage, trialBalancePage } from "./pages/reports.tsx";
import { accountsPage, newJournalEntryPage } from "./pages/accounts.tsx";
import { settingsPage } from "./pages/settings.tsx";

const periodSchema = {
  period: { type: "string", enum: ["this-month", "last-month", "this-quarter", "last-quarter", "this-year", "last-year", "custom"], description: "Preset period (default this-month)" },
  from: { type: "string", description: "Start date YYYY-MM-DD (with period=custom)" },
  to: { type: "string", description: "End date YYYY-MM-DD (with period=custom)" },
};
const qOf = (input: unknown) => {
  const o = (input ?? {}) as Record<string, unknown>;
  return { get: (k: string) => (o[k] === undefined || o[k] === null ? null : String(o[k])) };
};

export const books: Area = {
  id: "books",
  pages: {
    "": overviewPage,
    reports: reportsHub,
    "reports/profit-and-loss": profitAndLossPage,
    "reports/balance-sheet": balanceSheetPage,
    "reports/cash-flow": cashFlowPage,
    "reports/trial-balance": trialBalancePage,
    "reports/aging": agingPage,
    "reports/tax": taxPage,
    "reports/journal": journalPage,
    "reports/journal/new": newJournalEntryPage,
    "reports/accounts": accountsPage,
    settings: settingsPage,
  },
  overview: overviewWidget,
  ops,
  reads: {
    /** GET overview -> the Overview numbers and to-dos for the caller. */
    overview: async ({ ctx }) => overviewFor(ctx),
    /** GET reports -> list; reports/<key>?period|from|to|asOf|compare -> JSON; reports/journal/<id> -> entry. */
    reports: async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.financeView);
      if (!rest[0]) return { reports: Object.entries(REPORTS).map(([key, label]) => ({ key, label })) };
      if (rest[0] === "journal" && rest[1]) return tx(ctx, (sql) => entryDetail(sql, ctx, rest[1]!));
      return tx(ctx, (sql) => runReport(sql, ctx, rest[0]!, query));
    },
    /** GET accounts -> chart with balances; accounts/<id>?period|from|to -> ledger with running balance. */
    accounts: async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.financeView);
      if (rest[0]) return tx(ctx, (sql) => ledgerReport(sql, ctx, rest[0]!, query));
      return tx(ctx, async (sql) => ({ accounts: (await accountsWithBalances(sql, ctx, query.get("archived") === "1")).map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, cashFlowCategory: a.cashFlowCategory ?? null, isSystem: a.isSystem, archived: !!a.archived, balance: a.balance })) }));
    },
    /** GET journal?period|from|to|source -> entries; journal/<id> -> entry with lines. */
    journal: async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.financeView);
      if (rest[0]) return tx(ctx, (sql) => entryDetail(sql, ctx, rest[0]!));
      return tx(ctx, (sql) => runReport(sql, ctx, "journal", query));
    },
    /** GET finance-settings -> books settings, tax rates, exchange rates. */
    "finance-settings": async ({ ctx }) => {
      ctx.requirePermission(PERM.settingsManage);
      return tx(ctx, async (sql) => ({ books: await getBooks(sql, ctx), taxRates: await listTaxRates(sql, ctx, { includeArchived: true }), fxRates: await fxRates(sql, ctx) }));
    },
  },
  raw,
  jobs: [anomaliesJob],
  tools: [
    {
      id: "erp.get_profit_and_loss",
      description: "Profit and loss (income, costs, net profit by account) for a period, optionally compared to the previous period. Amounts in minor units of the base currency.",
      inputSchema: { type: "object", properties: { ...periodSchema, compare: { type: "boolean", description: "Include the previous period" } } },
      permission: PERM.financeView as PermissionKey,
      destructive: false,
      run: async (input, ctx) => tx(ctx, (sql) => pnlReport(sql, ctx, qOf(input))),
    },
    {
      id: "erp.get_balance_sheet",
      description: "Balance sheet (assets, liabilities, equity) as of a date. Amounts in minor units of the base currency.",
      inputSchema: { type: "object", properties: { asOf: { type: "string", description: "Date YYYY-MM-DD (default today)" } } },
      permission: PERM.financeView as PermissionKey,
      destructive: false,
      run: async (input, ctx) => tx(ctx, (sql) => balanceSheetReport(sql, ctx, qOf(input))),
    },
  ],
  entities: {
    journal_entry: async (entryId, ctx) => {
      if (!ctx.can(PERM.financeView)) return null;
      try {
        const e = await tx(ctx, (sql) => entryDetail(sql, ctx, entryId));
        const total = e.lines.reduce((s, l) => s + l.debit, 0);
        return { title: `Journal entry #${e.number}`, subtitle: e.memo || undefined, fields: [{ label: "Date", value: e.date }, { label: "Amount", value: money(total, e.currency) }], url: ctx.href("reports", "journal", e.id), icon: "book-open" };
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    },
  },
  /** Demo: one opening bank balance at the start of the year (idempotent). */
  demo: async (ctx) => {
    await tx(ctx, async (sql) => {
      const [has] = await sql`select 1 from one_erp.journal_entries where workspace_id = ${ctx.workspace.id} and source_type = 'opening' limit 1`;
      if (has) return;
      const b = await getBooks(sql, ctx);
      const sys = await systemAccounts(sql, ctx);
      const t = await today(ctx);
      let date = addDays(`${t.slice(0, 4)}-01-01`, -1);
      if (b.lockDate && date <= b.lockDate) date = addDays(b.lockDate, 1);
      const accts = await listAccounts(sql, ctx);
      const capital = accts.find((a) => a.code === "3000")?.id ?? sys.openingBalances;
      await postEntry(sql, ctx, {
        date,
        sourceType: "opening",
        memo: "Opening balances",
        lines: [
          { accountId: sys.bank, debit: 2_500_000, credit: 0, memo: "Opening balance" },
          { accountId: capital, debit: 0, credit: 2_500_000, memo: "Opening balance" },
        ],
      });
      await ctx.audit.log({ action: "erp.journal.opening_posted", targetType: "journal_entry", data: { demo: true } });
    });
  },
};
