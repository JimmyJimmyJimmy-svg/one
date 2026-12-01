/** Reports hub + every report page + journal list/detail + account ledger. */
import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, Button, EmptyState, Icon } from "@one/ui";
import type { PageArgs } from "../../../server/area.ts";
import { PERM } from "../../../server/permissions.ts";
import { tx } from "../../../server/util.ts";
import { DetailList, ListTable, Screen, Section, Stat, StatGrid, Hint } from "../../../ui/kit.tsx";
import { OpButton } from "../../../ui/OpForm.tsx";
import { dateLabel, money, percent } from "../../../ui/fmt.ts";
import { agingReport, balanceSheetReport, cashFlowReport, entryDetail, journalReport, ledgerReport, pnlReport, qFrom, REPORTS, sourceLabel, taxReport, trialBalanceReport, type AmountRow } from "../data.ts";
import { apiHref, AsOfPicker, DownloadLink, PeriodPicker, periodQuery, rangeQuery, reportTabs } from "./common.tsx";

const BUCKET_LABEL: Record<string, string> = { current: "Not due yet", "1-30": "1-30 days late", "31-60": "31-60 days", "61-90": "61-90 days", "90+": "Over 90 days" };

const REPORT_INFO: { key: keyof typeof REPORTS; icon: string; text: string }[] = [
  { key: "profit-and-loss", icon: "trending-up", text: "Income, costs and profit for a period, compared to the one before." },
  { key: "balance-sheet", icon: "layers", text: "What the business owns and owes on a date." },
  { key: "cash-flow", icon: "arrow-up-down", text: "Where cash came from and went, by day-to-day, investing and financing." },
  { key: "aging", icon: "clock", text: "Unpaid invoices and bills, by how late they are." },
  { key: "tax", icon: "hash", text: "Tax collected on sales and paid on purchases." },
  { key: "trial-balance", icon: "list", text: "A check that your books add up, account by account." },
];

export async function reportsHub({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  return (
    <Screen title="Reports" breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Reports" }]} description="See how the business is doing. Accounts lists the categories your money is sorted into; Journal lists every transaction." tabs={reportTabs(ctx, "reports")}>
      <div className="grid grid-cols-1 gap-3 @sm/main:grid-cols-2 @lg/main:gap-4 @lg/main:grid-cols-3">
        {REPORT_INFO.map((r) => (
          <Link key={r.key} href={ctx.href("reports", r.key)} className="flex gap-3 rounded-lg bg-surface p-5 shadow-card hover:ring-2 hover:ring-accent/20">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-subtle text-muted"><Icon name={r.icon} size={18} /></span>
            <span className="min-w-0">
              <span className="block font-semibold text-fg">{REPORTS[r.key]}</span>
              <span className="mt-0.5 block text-sm text-muted">{r.text}</span>
            </span>
          </Link>
        ))}
      </div>
    </Screen>
  );
}

/** Totals row text: bold so totals stand apart from the lines above. */
const B = (x: ReactNode) => (x === "" || x === null || x === undefined ? x : <strong className="font-semibold text-fg">{x}</strong>);
const bold = (cells: ReactNode[]) => cells.map(B);

/** "Reports › <this report>" (parent link + current page, like Invoices › New invoice). */
function crumbs(ctx: PageArgs["ctx"], current: string) {
  return [{ label: "Reports", href: ctx.href("reports") }, { label: current }];
}

function csvButton(ctx: PageArgs["ctx"], report: string, query: string) {
  return <DownloadLink href={`${apiHref(ctx, "export", report)}${query}`}><Icon name="download" size={16} /> Download CSV</DownloadLink>;
}

function amountRows(ctx: PageArgs["ctx"], rows: AmountRow[], currency: string, from: string, to: string, compare: boolean) {
  return rows.map((r) => ({
    key: r.account.id,
    href: ctx.href("reports", "accounts", r.account.id) + rangeQuery(from, to),
    cells: [
      r.account.name,
      ...(compare ? [money(r.previous ?? 0, currency), r.change === null || r.change === undefined ? "—" : percent(r.change)] : []),
      money(r.amount, currency),
    ],
  }));
}

export async function profitAndLossPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => pnlReport(sql, ctx, qFrom(searchParams)));
  const compare = !!r.previousPeriod;
  const cols = [{ header: "Account" }, ...(compare ? [{ header: "Previous", align: "right" as const }, { header: "Change", align: "right" as const, hideOnMobile: true }] : []), { header: "This period", align: "right" as const }];
  const foot = (label: string, t: { amount: number; previous?: number; change?: number | null }) => [label, ...(compare ? [money(t.previous ?? 0, r.currency), t.change == null ? "—" : percent(t.change)] : []), money(t.amount, r.currency)];
  const section = (title: string, s: { rows: AmountRow[]; total: { amount: number; previous?: number; change?: number | null } }, totalLabel: string, description?: string) =>
    s.rows.length ? (
      <Section title={title} description={description}>
        <ListTable columns={cols} rows={amountRows(ctx, s.rows, r.currency, r.period.from, r.period.to, compare)} footer={bold(foot(totalLabel, s.total))} />
      </Section>
    ) : null;
  const empty = !r.income.rows.length && !r.expenses.rows.length && !r.costOfSales.rows.length;
  return (
    <Screen title="Profit and loss" breadcrumbs={crumbs(ctx, "Profit and loss")}>
      <PeriodPicker action={ctx.href("reports", "profit-and-loss")} period={r.period} compare={compare} download={csvButton(ctx, "profit-and-loss", periodQuery(r.period, { compare: compare ? "1" : undefined }))} />
      <StatGrid>
        <Stat label="Income" value={money(r.income.total.amount, r.currency)} hint={compare ? `Before: ${money(r.income.total.previous ?? 0, r.currency)}` : undefined} />
        <Stat label="Costs" value={money(r.costOfSales.total.amount + r.expenses.total.amount, r.currency)} hint={compare ? `Before: ${money((r.costOfSales.total.previous ?? 0) + (r.expenses.total.previous ?? 0), r.currency)}` : undefined} />
        <Stat label="Gross profit" value={money(r.grossProfit.amount, r.currency)} />
        <Stat label="Net profit" value={money(r.netProfit.amount, r.currency)} tone={r.netProfit.amount < 0 ? "danger" : undefined} hint={compare && r.netProfit.change != null ? `${r.netProfit.change > 0 ? "+" : ""}${percent(r.netProfit.change)} vs previous` : undefined} />
      </StatGrid>
      {empty ? <EmptyState icon="chart-column" title="Nothing recorded in this period" description="Income and costs show up here once invoices, expenses or journal entries fall in these dates." /> : null}
      {section("Income", r.income, "Total income")}
      {section("Cost of sales", r.costOfSales, "Total cost of sales", "What the things you sold cost you to buy or make (cost of goods sold).")}
      {section("Expenses", r.expenses, "Total expenses")}
      {!empty ? (
        // Final line without a repeated table header: label left, figures right.
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-lg bg-surface px-5 py-4 shadow-card">
          <span className="font-semibold text-fg">Net profit</span>
          <span className="flex items-baseline gap-4 tabular-nums">
            {compare ? <span className="text-sm text-muted">Previous {money(r.netProfit.previous ?? 0, r.currency)}{r.netProfit.change != null ? ` · ${percent(r.netProfit.change)}` : ""}</span> : null}
            <span className={`font-semibold ${r.netProfit.amount < 0 ? "text-danger" : "text-fg"}`}>{money(r.netProfit.amount, r.currency)}</span>
          </span>
        </div>
      ) : null}
    </Screen>
  );
}

export async function balanceSheetPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => balanceSheetReport(sql, ctx, qFrom(searchParams)));
  const cols = [{ header: "Account" }, { header: "Balance", align: "right" as const }];
  const rows = (xs: { account: { id: string; code: string; name: string }; amount: number }[]) =>
    xs.map((x) => ({ key: x.account.id, href: ctx.href("reports", "accounts", x.account.id) + `?period=custom&from=1900-01-01&to=${r.asOf}`, cells: [x.account.name, money(x.amount, r.currency)] }));
  return (
    <Screen title="Balance sheet" breadcrumbs={crumbs(ctx, "Balance sheet")}>
      <AsOfPicker action={ctx.href("reports", "balance-sheet")} asOf={r.asOf} download={csvButton(ctx, "balance-sheet", `?asOf=${r.asOf}`)} />
      <StatGrid>
        <Stat label="Total assets" value={money(r.assets.total, r.currency)} />
        <Stat label="Total liabilities" value={money(r.liabilities.total, r.currency)} />
        <Stat label="Equity" value={money(r.totalEquity, r.currency)} />
        <Stat label="Check" value={r.balanced ? "Balanced" : "Out of balance"} tone={r.balanced ? "success" : "danger"} />
      </StatGrid>
      <Section title="What the business owns">
        <ListTable columns={cols} rows={rows(r.assets.rows)} footer={bold(["Total assets", money(r.assets.total, r.currency)])} empty={<Hint>No assets recorded yet.</Hint>} />
      </Section>
      <Section title="What the business owes">
        <ListTable columns={cols} rows={rows(r.liabilities.rows)} footer={bold(["Total liabilities", money(r.liabilities.total, r.currency)])} empty={<Hint>No liabilities recorded yet.</Hint>} />
      </Section>
      <Section title="Equity">
        <ListTable
          columns={cols}
          rows={[
            ...rows(r.equity.rows),
            { key: "retained", cells: ["Profit from earlier years", money(r.retainedEarnings, r.currency)] },
            { key: "current", cells: ["Profit this year", money(r.currentYearEarnings, r.currency)] },
          ]}
          footer={bold(["Total equity", money(r.totalEquity, r.currency)])}
        />
      </Section>
      <ListTable columns={cols} rows={[{ key: "le", cells: bold(["Liabilities + equity", money(r.liabilitiesAndEquity, r.currency)]) }]} />
    </Screen>
  );
}

export async function cashFlowPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => cashFlowReport(sql, ctx, qFrom(searchParams)));
  const cols = [{ header: "" }, { header: "Amount", align: "right" as const }];
  return (
    <Screen title="Cash flow" breadcrumbs={crumbs(ctx, "Cash flow")}>
      <PeriodPicker action={ctx.href("reports", "cash-flow")} period={r.period} download={csvButton(ctx, "cash-flow", periodQuery(r.period))} />
      <ListTable
        columns={cols}
        rows={[
          { key: "opening", cells: ["Cash at the start", money(r.opening, r.currency)] },
          { key: "op", cells: ["From day-to-day business", money(r.operating, r.currency)] },
          { key: "inv", cells: ["From buying or selling equipment", money(r.investing, r.currency)] },
          { key: "fin", cells: ["From loans and the owner", money(r.financing, r.currency)] },
          { key: "net", cells: bold(["Net change in cash", money(r.net, r.currency)]) },
        ]}
        footer={bold(["Cash at the end", money(r.closing, r.currency)])}
      />
      <Hint>Cash means your bank and cash accounts. Transfers between them are not counted.</Hint>
    </Screen>
  );
}

export async function trialBalancePage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => trialBalanceReport(sql, ctx, qFrom(searchParams)));
  return (
    <Screen title="Trial balance" breadcrumbs={crumbs(ctx, "Trial balance")}
      description="A check that your books add up: every account's balance on one date. Debits (money going into an account) and credits (money coming out) should have the same total.">
      <AsOfPicker action={ctx.href("reports", "trial-balance")} asOf={r.asOf} download={csvButton(ctx, "trial-balance", `?asOf=${r.asOf}`)} />
      <div className="flex items-center gap-2 text-sm">
        {r.balanced ? <><Badge tone="success">Debits equal credits</Badge><span className="text-muted">Your books add up.</span></> : <><Badge tone="danger">Debits and credits differ</Badge><span className="text-muted">Something was recorded on one side only. Check recent journal entries.</span></>}
      </div>
      <ListTable
        columns={[{ header: "Account" }, { header: "Debit", align: "right" }, { header: "Credit", align: "right" }]}
        rows={r.rows.map((x) => ({
          key: x.account.id,
          href: ctx.href("reports", "accounts", x.account.id) + `?period=custom&from=1900-01-01&to=${r.asOf}`,
          cells: [`${x.account.code} ${x.account.name}`, x.debit ? money(x.debit, r.currency) : "", x.credit ? money(x.credit, r.currency) : ""],
        }))}
        footer={bold(["Total", money(r.totalDebit, r.currency), money(r.totalCredit, r.currency)])}
        empty={<EmptyState icon="list" title="No entries yet" description="Balances appear once something is recorded." />}
      />
    </Screen>
  );
}

export async function agingPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => agingReport(sql, ctx, qFrom(searchParams)));
  const cols = [{ header: "Name" }, ...r.buckets.map((b) => ({ header: BUCKET_LABEL[b] ?? b, align: "right" as const, hideOnMobile: true })), { header: "Total", align: "right" as const }];
  const table = (t: typeof r.receivables, empty: string) => (
    <ListTable
      columns={cols}
      rows={t.rows.map((x) => ({ key: x.partyId ?? "none", cells: [x.party, ...r.buckets.map((b) => (x.buckets[b] ? money(x.buckets[b], r.currency) : "")), money(x.total, r.currency)] }))}
      footer={bold(["Total", ...r.buckets.map((b) => money(t.totals[b], r.currency)), money(t.total, r.currency)])}
      empty={<Hint>{empty}</Hint>}
    />
  );
  return (
    <Screen title="Who owes what" breadcrumbs={crumbs(ctx, "Who owes what")}>
      <AsOfPicker action={ctx.href("reports", "aging")} asOf={r.asOf} download={csvButton(ctx, "aging", `?asOf=${r.asOf}`)} />
      <StatGrid>
        <Stat label="Customers owe you" value={money(r.receivables.total, r.currency)} href={ctx.href("invoices") + "?status=overdue"} hint={`${money(r.receivables.total - r.receivables.totals.current, r.currency)} late`} />
        <Stat label="You owe suppliers" value={money(r.payables.total, r.currency)} hint={`${money(r.payables.total - r.payables.totals.current, r.currency)} late`} />
      </StatGrid>
      <Section title="Customers who owe you">{table(r.receivables, "No unpaid invoices.")}</Section>
      <Section title="Suppliers you owe">{table(r.payables, "No unpaid bills.")}</Section>
    </Screen>
  );
}

export async function taxPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.financeView);
  const r = await tx(ctx, (sql) => taxReport(sql, ctx, qFrom(searchParams)));
  return (
    <Screen title="Tax summary" breadcrumbs={crumbs(ctx, "Tax summary")}>
      <PeriodPicker action={ctx.href("reports", "tax")} period={r.period} download={csvButton(ctx, "tax", periodQuery(r.period))} />
      <StatGrid>
        <Stat label="Collected on sales" value={money(r.collected, r.currency)} />
        <Stat label="Paid on purchases" value={money(r.paid, r.currency)} />
        <Stat label={r.net >= 0 ? "To pay" : "To claim back"} value={money(Math.abs(r.net), r.currency)} tone={r.net > 0 ? "warning" : "success"} />
      </StatGrid>
      <ListTable
        columns={[{ header: "Tax" }, { header: "Sales", align: "right", hideOnMobile: true }, { header: "Collected", align: "right" }, { header: "Purchases", align: "right", hideOnMobile: true }, { header: "Paid", align: "right" }, { header: "Net", align: "right" }]}
        rows={r.rows.map((x) => ({ key: `${x.taxRateId}|${x.taxComponentId}`, cells: [x.ratePercent != null ? `${x.name} (${percent(x.ratePercent)})` : x.name, money(x.salesBase, r.currency), money(x.collected, r.currency), money(x.purchasesBase, r.currency), money(x.paid, r.currency), money(x.net, r.currency)] }))}
        footer={bold(["Total", "", money(r.collected, r.currency), "", money(r.paid, r.currency), money(r.net, r.currency)])}
        empty={<EmptyState icon="hash" title="No tax in this period" description="Tax shows here when invoices or expenses with a tax rate are recorded." />}
      />
      <Hint>A summary to help you file. One does not file tax returns for you.</Hint>
    </Screen>
  );
}

const sourceHref = (ctx: PageArgs["ctx"], source: string, id: string | null) => {
  if (!id) return null;
  if (source === "invoice" || source === "credit_note") return ctx.href("invoices", id);
  if (source === "expense") return ctx.href("expenses", id);
  if (source === "payroll") return ctx.href("payroll", id);
  return null;
};

export async function journalPage(args: PageArgs) {
  const { ctx, rest, searchParams } = args;
  ctx.requirePermission(PERM.financeView);
  if (rest[0]) return entryPage(args);
  const r = await tx(ctx, (sql) => journalReport(sql, ctx, qFrom(searchParams)));
  const canPost = ctx.can(PERM.ledgerManage);
  return (
    <Screen
      title="Journal"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Journal" }]}
      description="Every transaction in your books, newest first. Invoices, expenses, payroll and bank imports add entries for you; add one by hand only to correct something."
      tabs={reportTabs(ctx, "journal")}
      actions={canPost ? <Button href={ctx.href("reports", "journal", "new")} icon="plus">New journal entry</Button> : undefined}
    >
      <PeriodPicker action={ctx.href("reports", "journal")} period={r.period} download={csvButton(ctx, "journal", periodQuery(r.period))} />
      <ListTable
        columns={[{ header: "Entry" }, { header: "Date" }, { header: "Type", hideOnMobile: true }, { header: "Description" }, { header: "Amount", align: "right" }]}
        rows={r.entries.map((e) => ({
          key: e.id,
          href: ctx.href("reports", "journal", e.id),
          cells: [`#${e.number}`, dateLabel(e.date), sourceLabel(e.source), <span key="d">{e.memo || "—"}{e.reversed ? <> <Badge tone="neutral">Reversed</Badge></> : null}</span>, money(e.total, r.currency)],
        }))}
        empty={<EmptyState icon="book-open" title="No entries in this period" description="Entries appear as you invoice, record expenses and import the bank." action={canPost ? <Button href={ctx.href("reports", "journal", "new")} icon="plus">New journal entry</Button> : undefined} />}
      />
    </Screen>
  );
}

async function entryPage({ ctx, rest }: PageArgs) {
  const e = await tx(ctx, (sql) => entryDetail(sql, ctx, rest[0]!));
  const src = sourceHref(ctx, e.source, e.sourceId);
  const canReverse = ctx.can(PERM.ledgerManage) && (e.source === "manual" || e.source === "opening") && !e.reversedBy && !e.reverses;
  const td = e.lines.reduce((s, l) => s + l.debit, 0), tc = e.lines.reduce((s, l) => s + l.credit, 0);
  return (
    <Screen
      title={`Journal entry #${e.number}`}
      breadcrumbs={[{ label: "Journal", href: ctx.href("reports", "journal") }, { label: `Entry #${e.number}` }]}
      actions={canReverse ? <OpButton ws={ctx.workspace.slug} op="journal.reverse" fields={{ id: e.id }} label="Reverse entry" variant="secondary" confirm="This posts an opposite entry so the original no longer counts. The original stays in the history." /> : undefined}
    >
      <Section>
        <DetailList
          items={[
            { label: "Date", value: dateLabel(e.date) },
            { label: "Type", value: src ? <Link className="text-accent hover:underline" href={src}>{sourceLabel(e.source)}</Link> : sourceLabel(e.source) },
            { label: "Description", value: e.memo || "—" },
            ...(e.reversedBy ? [{ label: "Reversed by", value: <Link className="text-accent hover:underline" href={ctx.href("reports", "journal", e.reversedBy.id)}>#{e.reversedBy.number}</Link> }] : []),
            ...(e.reverses ? [{ label: "Reverses", value: <Link className="text-accent hover:underline" href={ctx.href("reports", "journal", e.reverses.id)}>#{e.reverses.number}</Link> }] : []),
          ]}
        />
      </Section>
      <ListTable
        columns={[{ header: "Account" }, { header: "Note", hideOnMobile: true }, { header: "Debit", align: "right" }, { header: "Credit", align: "right" }]}
        rows={e.lines.map((l, k) => ({
          key: String(k),
          href: ctx.href("reports", "accounts", l.account.id) + `?period=custom&from=${e.date}&to=${e.date}`,
          cells: [`${l.account.code} ${l.account.name}`, [l.party, l.memo].filter(Boolean).join(" · "), l.debit ? money(l.debit, e.currency) : "", l.credit ? money(l.credit, e.currency) : ""],
        }))}
        footer={bold(["Total", "", money(td, e.currency), money(tc, e.currency)])}
      />
    </Screen>
  );
}

export async function ledgerPage({ ctx, rest, searchParams }: PageArgs, editSection?: ReactNode) {
  const r = await tx(ctx, (sql) => ledgerReport(sql, ctx, rest[0]!, qFrom(searchParams)));
  return (
    <Screen
      title={`${r.account.code} ${r.account.name}`}
      description={r.account.archived ? "Archived: takes no new entries." : undefined}
      breadcrumbs={[{ label: "Accounts", href: ctx.href("reports", "accounts") }, { label: r.account.name }]}
    >
      <PeriodPicker action={ctx.href("reports", "accounts", r.account.id)} period={r.period} download={csvButton(ctx, `accounts/${r.account.id}`, periodQuery(r.period))} />
      <StatGrid>
        <Stat label="Balance at the start" value={money(r.opening, r.currency)} />
        <Stat label="Balance at the end" value={money(r.closing, r.currency)} />
      </StatGrid>
      <ListTable
        columns={[{ header: "Date" }, { header: "Description" }, { header: "Entry", hideOnMobile: true }, { header: "Debit", align: "right", hideOnMobile: true }, { header: "Credit", align: "right", hideOnMobile: true }, { header: "Balance", align: "right" }]}
        rows={r.lines.map((l, k) => ({
          key: `${l.entryId}-${k}`,
          href: ctx.href("reports", "journal", l.entryId),
          cells: [dateLabel(l.date), [l.description, l.party].filter(Boolean).join(" · "), `#${l.number}`, l.debit ? money(l.debit, r.currency) : "", l.credit ? money(l.credit, r.currency) : "", money(l.balance, r.currency)],
        }))}
        empty={<EmptyState icon="book-open" title="No entries in this period" />}
      />
      {editSection}
    </Screen>
  );
}
