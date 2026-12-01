/** Module home: money at a glance + to-dos (finance), or own to-dos + quick actions (everyone else). */
import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, Button, Icon } from "@one/ui";
import type { PageArgs } from "../../../server/area.ts";
import { PERM } from "../../../server/permissions.ts";
import { Screen, Section, Stat as Tile, StatGrid } from "../../../ui/kit.tsx";
import { OpButton } from "../../../ui/OpForm.tsx";
import { money } from "../../../ui/fmt.ts";
import { overviewFor, type OverviewData, type Todo } from "../data.ts";

function TodoList({ todos, currency, empty }: { todos: Todo[]; currency: string; empty: string }) {
  if (!todos.length) return <p className="flex items-center gap-2 text-sm text-muted"><Icon name="circle-check" size={16} className="text-success" /> {empty}</p>;
  return (
    <ul className="-my-1 divide-y divide-border">
      {todos.map((t) => (
        <li key={t.key}>
          <Link href={t.href} className="flex min-h-11 items-center justify-between gap-3 py-2 hover:text-accent">
            <span className="min-w-0 text-sm">{t.label}{t.amount ? <span className="text-muted"> · {money(t.amount, currency)}</span> : null}</span>
            <span className="flex shrink-0 items-center gap-2">
              <Badge tone={t.tone ?? "neutral"}>{t.count}</Badge>
              <Icon name="chevron-right" size={16} className="text-faint" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * The four money figures, shared by Overview and the Home widget (same set, same wording).
 * Hints wrap to at most two lines on phone rather than being cut off.
 * "Cash in your books" is the books figure; it can differ from the bank's statement until bank lines are reviewed.
 */
function Kpis({ ctx, f, c, bankLines, flat }: { ctx: PageArgs["ctx"]; f: NonNullable<OverviewData["finance"]>; c: string; bankLines: number; flat?: boolean }) {
  const h = (x: string) => <span className="line-clamp-2">{x}</span>;
  const loss = f.month.profit < 0;
  // Each tile fills its grid cell so siblings in a row are the same height.
  // (Tiles only: the unboxed Home figures size to their content.)
  const eq = (key: string, node: ReactNode) => <div key={key} className={flat ? "min-w-0" : "[&>*]:h-full [&>a>div]:h-full"}>{node}</div>;
  const long = flat && [f.cash, f.owedToYou, f.youOwe, Math.abs(f.month.profit)].some((v) => money(v, c).length > 9);
  const Stat = flat ? (p: Parameters<typeof Figure>[0]) => <Figure {...p} long={long} /> : Tile;
  return (
    <>
      {eq("cash", <Stat label="Cash in your books" value={money(f.cash, c)} href={ctx.href("bank")} hint={h(bankLines ? `${bankLines} bank ${bankLines === 1 ? "line" : "lines"} to review` : "Bank and cash")} />)}
      {eq("owed", <Stat label="Owed to you" value={money(f.owedToYou, c)} hint={h(f.overdueCount ? `${money(f.overdue, c)} overdue` : "Nothing overdue")} tone={f.overdueCount ? "warning" : undefined} href={ctx.href("invoices") + (f.overdueCount ? "?status=overdue" : "")} />)}
      {eq("owe", <Stat label="You owe" value={money(f.youOwe, c)} tone={f.billsOverdueCount ? "warning" : undefined} href={ctx.href("expenses") + "?status=unpaid"}
        hint={h(f.billsOverdueCount ? `${money(f.billsOverdue, c)} overdue` : f.billsDueSoonCount ? `${money(f.billsDueSoon, c)} due soon` : "Nothing overdue")} />)}
      {eq("pl", <Stat label={loss ? "Loss this month" : "Profit this month"} value={money(Math.abs(f.month.profit), c)} tone={loss ? "danger" : undefined} hint={h(`Income ${money(f.month.income, c)}`)} href={ctx.href("reports", "profit-and-loss") + "?period=this-month"} />)}
    </>
  );
}

/**
 * Home-widget figure (Daylight Home reference): no card, label / display figure / sub-line. Same props and link as Stat;
 * a status tone colours the sub-line. In the one-row layout (main >= 960) the figure scales with main's width
 * (2.4cqi: ~23 px at 960, 28 px from ~1170); `long` (any of the four amounts longer than "$5,250.82") steps it down
 * (1.9cqi, 18-24 px) so six-figure amounts fit their quarter. overflow-wrap is the last resort.
 */
function Figure({ label, value, hint, tone, href, long }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "warning" | "danger"; href: string; long?: boolean }) {
  const color = tone === "danger" ? "font-semibold text-danger" : tone === "warning" ? "font-semibold text-warning" : "text-muted";
  return (
    <Link href={href} className="group block min-w-0 rounded-[10px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent">
      <div className="text-[13px] text-muted">{label}</div>
      <div className={`mt-1.5 font-display text-[22px] leading-[1.15] tracking-[-0.03em] text-fg tabular-nums [overflow-wrap:anywhere] group-hover:text-accent @sm/main:text-[28px] ${long ? "@lg/main:text-[clamp(18px,1.9cqi,24px)]" : "@lg/main:text-[clamp(22px,2.4cqi,28px)]"}`}>{value}</div>
      {hint ? <div className={`mt-1.5 text-[13px] ${color}`}>{hint}</div> : null}
    </Link>
  );
}

/** Home-widget to-dos: pill rows with a count chip (two per row when the card is wide enough). Same items and links as TodoList. */
function TodoPills({ todos, currency, empty }: { todos: Todo[]; currency: string; empty: string }) {
  if (!todos.length) return <p className="flex items-center gap-2 text-sm text-muted"><Icon name="circle-check" size={16} className="text-success" /> {empty}</p>;
  return (
    <ul className="grid grid-cols-1 gap-2 @sm/main:grid-cols-2">
      {todos.map((t) => (
        <li key={t.key} className="min-w-0">
          <Link href={t.href} className="flex min-h-11 items-center justify-between gap-3 rounded-full bg-subtle py-2 pl-4 pr-2.5 hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
            <span className="min-w-0 text-sm">{t.label}{t.amount ? <span className="whitespace-nowrap pl-2 text-muted">{money(t.amount, currency)}</span> : null}</span>
            <Badge tone={t.tone ?? "neutral"}>{t.count}</Badge>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const bankLinesOf = (todos: Todo[]) => todos.find((t) => t.key === "bank_lines")?.count ?? 0;

const QA = "max-lg:h-11";

/** Things to do (not places to go): each opens a form. */
function quickActions(ctx: PageArgs["ctx"]) {
  const out = [];
  if (ctx.can(PERM.expenseSubmit)) out.push(<Button key="e" href={ctx.href("expenses", "new")} variant="secondary" icon="wallet" className={QA}>New expense</Button>);
  if (ctx.can(PERM.ledgerManage)) out.push(<Button key="j" href={ctx.href("reports", "journal", "new")} variant="secondary" icon="book-open" className={QA}>New journal entry</Button>);
  if (ctx.can(PERM.timeoffRequest)) out.push(<Button key="t" href={ctx.href("people", "time-off")} variant="secondary" icon="calendar" className={QA}>Request time off</Button>);
  return out;
}

function GetStarted({ ctx, s }: { ctx: PageArgs["ctx"]; s: NonNullable<OverviewData["getStarted"]> }) {
  const steps = [
    { done: s.settingsReviewed, label: "Check your country and currency", href: ctx.href("settings") },
    { done: s.bankAccountAdded, label: "Add your bank account", href: ctx.href("bank") },
    { done: s.firstInvoice, label: "Create your first invoice", href: ctx.href("invoices", "new") },
    { done: s.statementImported, label: "Import a bank statement", href: ctx.href("bank") },
  ];
  return (
    <Section title="Get started" description="Four steps to get your books going.">
      <ol className="-my-1 divide-y divide-border">
        {steps.map((st, k) => (
          <li key={k}>
            <Link href={st.href} className="flex min-h-11 items-center gap-3 py-2 text-sm hover:text-accent">
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs ${st.done ? "border-success bg-success text-accent-fg" : "border-border text-muted"}`}>
                {st.done ? <Icon name="check" size={14} /> : k + 1}
              </span>
              <span className={st.done ? "text-muted line-through" : ""}>{st.label}</span>
            </Link>
          </li>
        ))}
      </ol>
    </Section>
  );
}

export async function overviewPage({ ctx }: PageArgs) {
  const d = await overviewFor(ctx);
  const c = d.currency;
  if (!d.finance) {
    return (
      <Screen title="Overview" description={`${ctx.workspace.name}: your things to do.`}>
        <Section title="Your to-dos"><TodoList todos={d.todos} currency={c} empty="Nothing waiting on you." /></Section>
        {quickActions(ctx).length ? <Section title="Quick actions"><div className="flex flex-wrap gap-2">{quickActions(ctx)}</div></Section> : null}
      </Screen>
    );
  }
  const f = d.finance;
  const primary = ctx.can(PERM.invoiceManage)
    ? <Button href={ctx.href("invoices", "new")} icon="plus">New invoice</Button>
    : ctx.can(PERM.expenseSubmit) ? <Button href={ctx.href("expenses", "new")} icon="plus">New expense</Button> : undefined;
  return (
    <Screen title="Overview" description={`${ctx.workspace.name} at a glance.`} actions={primary}>
      {d.getStarted ? <GetStarted ctx={ctx} s={d.getStarted} /> : null}
      <StatGrid>
        <Kpis ctx={ctx} f={f} c={c} bankLines={bankLinesOf(d.todos)} />
      </StatGrid>
      {/* Quick actions as one row of buttons (no half-empty card beside To do). */}
      {/* Phone: one full-width row per action; wider screens: one row of buttons. */}
      {quickActions(ctx).length ? <div className="grid grid-cols-1 gap-2 @sm/main:flex @sm/main:flex-wrap" aria-label="Quick actions">{quickActions(ctx)}</div> : null}
      <Section title="To do"><TodoList todos={d.todos} currency={c} empty="All caught up." /></Section>
      {d.findings.length ? (
        <Section title="Unusual spending" description="Spotted by the daily check. Take a look, then dismiss.">
          <ul className="-my-1 divide-y divide-border">
            {d.findings.map((x) => (
              <li key={x.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <span className="min-w-0 text-sm">
                  <Badge tone={x.severity === "high" ? "danger" : x.severity === "medium" ? "warning" : "neutral"}>{x.kind === "duplicate_bill" ? "Possible duplicate" : x.kind === "unusual_amount" ? "Unusual amount" : "Missing bill"}</Badge>{" "}
                  {x.recordType === "expense" && x.recordIds[0] ? <Link className="hover:text-accent" href={ctx.href("expenses", x.recordIds[0])}>{x.detail}</Link> : x.detail}
                </span>
                <OpButton ws={ctx.workspace.slug} op="finding.dismiss" fields={{ id: x.id }} label="Dismiss" size="sm" variant="ghost" />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </Screen>
  );
}

/** Workspace home widget: a few numbers (finance) or own to-dos. Kept small. */
export async function overviewWidget({ ctx }: PageArgs) {
  const d = await overviewFor(ctx);
  const c = d.currency;
  return (
    <div className="flex flex-col gap-5">
      {d.finance ? (
        // Same four figures as Overview, unboxed: one row when main >= 960 (the card spans two columns), else two by two.
        <div className="grid grid-cols-2 gap-x-4 gap-y-5 @lg/main:grid-cols-4">
          <Kpis ctx={ctx} f={d.finance} c={c} bankLines={bankLinesOf(d.todos)} flat />
        </div>
      ) : null}
      <TodoPills todos={d.todos.slice(0, 4)} currency={c} empty="Nothing waiting on you." />
      <Link href={ctx.href()} className="text-sm text-accent hover:underline">Open Operations</Link>
    </div>
  );
}
