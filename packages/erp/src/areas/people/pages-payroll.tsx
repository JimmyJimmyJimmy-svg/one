/** Payroll: runs list, new run, run detail (edit payslips, finalize), ledger lines. */
import { Button, EmptyState, NotFoundState, Field, Input, Select } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { listWith, NotFoundError, today, tx } from "../../server/util.ts";
import { getBooks } from "../../server/books.ts";
import { DetailList, FormGrid, Hint, ListTable, Screen, Section, sp, Stat, StatGrid, StatusBadge } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { dateLabel, majorString, money } from "../../ui/fmt.ts";
import { payrollTotals } from "../../domain/people.ts";
import { addDays, diffDays } from "../../domain/dates.ts";
import { entryLines, getRun, slipsFor, toRun } from "./data.ts";
import { hoursLabel, labelOf, monthBounds, PAY_FREQUENCIES } from "./lib.ts";
import { apiHref } from "./shared.tsx";

/** The period after `last`, on the same schedule (prefills "New payroll run"). */
export function nextPeriod(last: { periodEnd: string; frequency: string }): { start: string; end: string } {
  const start = addDays(last.periodEnd, 1);
  if (last.frequency === "weekly") return { start, end: addDays(start, 6) };
  if (last.frequency === "biweekly") return { start, end: addDays(start, 13) };
  const m = monthBounds(start.slice(0, 7), start);
  if (last.frequency === "semimonthly") return { start, end: start.slice(8) === "01" ? `${start.slice(0, 8)}15` : m.end };
  return { start, end: m.end };
}

export async function payrollPage({ ctx, rest }: PageArgs) {
  if (rest[0]) return runPage({ ctx, rest, searchParams: {} });
  ctx.requirePermission(PERM.payrollView);
  const nowP = today(ctx);
  nowP.catch(() => {}); // awaited below; overlaps the transaction
  const { runs, payable } = await tx(ctx, async (sql) => {
    // runs and the payable-people count in one statement (two cost ~2 round trips more)
    const { rows, extra } = await listWith(sql, sql`select r.*, count(s.id) as slips, coalesce(sum(s.gross), 0) as gross, coalesce(sum(s.net), 0) as net from one_erp.payroll_runs r
      left join one_erp.payslips s on s.run_id = r.id where r.workspace_id = ${ctx.workspace.id} group by r.id order by r.period_end desc, r.created_at desc limit 200`,
      sql`(select count(*) from one_erp.people where workspace_id = ${ctx.workspace.id} and archived_at is null and pay_type <> 'none') as _payable`);
    return { runs: rows.map((r) => ({ run: toRun(r), slips: Number(r.slips), gross: Number(r.gross), net: Number(r.net) })), payable: Number(extra._payable ?? 0) };
  });
  const manage = ctx.can(PERM.payrollManage);
  const draft = runs.find((r) => r.run.status === "draft");
  const last = runs.find((r) => r.run.status === "finalized");
  const next = last ? nextPeriod(last.run) : null;
  const newHref = next ? `${ctx.href("payroll", "new")}?${new URLSearchParams({ start: next.start, end: next.end, frequency: last!.run.frequency }).toString()}` : ctx.href("payroll", "new");
  const now = await nowP;
  const left = next ? diffDays(next.end, now) : 0;
  // Today inside the period -> "Current"; past its end -> ready to run; else "Next".
  const periodLabel = !next ? "" : now > next.end ? "Pay period ready to run" : now >= next.start ? "Current pay period" : "Next pay period";
  const periodValue = !next ? "" : now > next.end ? `Ended ${dateLabel(next.end)}` : now >= next.start ? (left === 0 ? "Ends today" : `Ends in ${left} ${left === 1 ? "day" : "days"}`) : `Starts ${dateLabel(next.start)}`;
  return (
    <Screen
      title="Payroll"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Payroll" }]}
      description="Record pay for each period. Payslips go to each person and wages are recorded in your books."
      actions={manage ? <Button href={draft ? ctx.href("payroll", draft.run.id) : newHref} icon={draft ? "pencil" : "plus"}>{draft ? "Finish draft run" : "New payroll run"}</Button> : undefined}
    >
      {draft && manage ? (
        // One action only (the header button); this note says what it's for. Wraps on phones.
        <div className="rounded-lg bg-surface p-5 shadow-card">
          <p className="break-words font-medium text-fg">A payroll run is waiting to be finalized</p>
          <p className="mt-1 text-sm text-muted">
            {`${dateLabel(draft.run.periodStart)} – ${dateLabel(draft.run.periodEnd)}, paid ${dateLabel(draft.run.payDate)}. Open it with "Finish draft run", check each payslip, then finalize.`}
          </p>
        </div>
      ) : null}
      {last ? (
        <div className="grid grid-cols-1 gap-3 @sm/main:grid-cols-3 @lg/main:gap-4 [&>*]:h-full [&>a>div]:h-full">
          {next ? <Stat label={periodLabel} value={periodValue} hint={`${dateLabel(next.start)} – ${dateLabel(next.end)}`} tone={now > next.end ? "warning" : undefined} /> : null}
          <Stat label="Last payroll" value={money(last.net, last.run.currency)} hint={`Net pay, paid ${dateLabel(last.run.payDate)}`} href={ctx.href("payroll", last.run.id)} />
          <Stat label="People on payroll" value={payable} hint={`${last.slips} paid last run`} href={ctx.href("people")} />
        </div>
      ) : null}
      <ListTable
        columns={[{ header: "Run" }, { header: "Period" }, { header: "Pay date", hideOnMobile: true }, { header: "People", hideOnMobile: true }, { header: "Status" }, { header: "Net pay", align: "right" }]}
        rows={runs.map(({ run, slips, net }) => ({
          key: run.id,
          href: ctx.href("payroll", run.id),
          cells: [run.number ?? "Draft", `${dateLabel(run.periodStart)} – ${dateLabel(run.periodEnd)}`, <span key="d"><span className="@lg/main:hidden">Paid </span>{dateLabel(run.payDate)}</span>, <span key="p">{slips}<span className="@lg/main:hidden">{slips === 1 ? " person" : " people"}</span></span>, <StatusBadge key="s" status={run.status} />, money(net, run.currency)],
        }))}
        empty={
          <EmptyState
            icon="dollar-sign"
            title="Run your first payroll"
            description={
              payable
                ? `Pick the pay period and pay date. Payslips for your ${payable === 1 ? "1 person" : `${payable} people`} with pay set up are prefilled from their salary or approved hours.`
                : "First add your people and set how they're paid (salary or hourly) on their profile. Then start a run for the pay period."
            }
            action={manage ? (payable ? <Button href={newHref} icon="plus">New payroll run</Button> : <Button href={ctx.href("people")} icon="users">Set up your people</Button>) : undefined}
          />
        }
      />
      <Hint>Payroll here records pay and payslips; it doesn't calculate tax or send money. Pay people from your bank as usual.</Hint>
    </Screen>
  );
}

export async function newRunPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.payrollManage);
  const now = await today(ctx);
  const isDay = (v: string | undefined): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const qs = { start: sp(searchParams, "start"), end: sp(searchParams, "end"), frequency: sp(searchParams, "frequency") };
  const m0 = monthBounds(undefined, now);
  const m = isDay(qs.start) && isDay(qs.end) && qs.start <= qs.end ? { start: qs.start, end: qs.end } : m0;
  const freq = PAY_FREQUENCIES.some((f) => f.value === qs.frequency) ? qs.frequency! : "monthly";
  const base = (await tx(ctx, (sql) => getBooks(sql, ctx))).baseCurrency;
  return (
    <Screen title="New payroll run" width="narrow" breadcrumbs={[{ label: "Payroll", href: ctx.href("payroll") }, { label: "New run" }]}>
      <Section description="Everyone on this pay schedule who worked in the period gets a payslip. You can adjust each one before finalizing.">
        <OpForm ws={ctx.workspace.slug} op="payroll.create" submitLabel="Create draft">
          <FormGrid>
            <Field label="Period start" htmlFor="periodStart"><Input name="periodStart" type="date" required defaultValue={m.start} className="h-10" /></Field>
            <Field label="Period end" htmlFor="periodEnd"><Input name="periodEnd" type="date" required defaultValue={m.end} className="h-10" /></Field>
            <Field label="Pay date" htmlFor="payDate"><Input name="payDate" type="date" required defaultValue={m.end} className="h-10" /></Field>
            <Field label="Pay schedule" htmlFor="frequency"><Select name="frequency" options={[...PAY_FREQUENCIES]} defaultValue={freq} className="[&_select]:h-10" /></Field>
            <Field label="Currency" htmlFor="currency" hint="Payroll is recorded in your base currency."><Input name="currency" defaultValue={base} readOnly className="h-10" /></Field>
          </FormGrid>
        </OpForm>
      </Section>
    </Screen>
  );
}

async function runPage({ ctx, rest }: PageArgs) {
  ctx.requirePermission(PERM.payrollView);
  const data = await tx(ctx, async (sql) => {
    try {
      const run = await getRun(sql, ctx, rest[0]!);
      return { run, slips: await slipsFor(sql, ctx, run.id), lines: run.entryId ? await entryLines(sql, ctx, run.entryId) : [] };
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  });
  if (!data) return <NotFoundState icon="search" title="This payroll run doesn't exist" action={<Button href={ctx.href("payroll")}>Back to payroll</Button>} />;
  const { run, slips, lines } = data;
  const ws = ctx.workspace.slug;
  const manage = ctx.can(PERM.payrollManage);
  const draft = run.status === "draft";
  const t = payrollTotals(slips);
  const ccy = run.currency;
  return (
    <Screen
      title={run.number ? `Payroll ${run.number}` : "Draft payroll"}
      description={`${dateLabel(run.periodStart)} – ${dateLabel(run.periodEnd)} · paid ${dateLabel(run.payDate)} · ${labelOf(PAY_FREQUENCIES, run.frequency)}`}
      breadcrumbs={[{ label: "Payroll", href: ctx.href("payroll") }, { label: run.number ?? "Draft" }]}
      actions={
        manage && draft ? (
          <OpButton ws={ws} op="payroll.finalize" fields={{ id: run.id }} label="Finalize" variant="primary" confirm={`Finalize this payroll? ${money(t.cost, ccy)} in wages and costs will be recorded in your books and each person gets their payslip. It can't be edited afterwards.`} />
        ) : (
          <StatusBadge status={run.status} />
        )
      }
    >
      <StatGrid>
        <Stat label="Gross pay" value={money(t.gross, ccy)} />
        <Stat label="Deductions" value={money(t.deductions, ccy)} />
        <Stat label="Net pay" value={money(t.net, ccy)} hint="Owed to your people" />
        <Stat label="Total cost" value={money(t.cost, ccy)} hint="Gross plus employer costs" />
      </StatGrid>
      {slips.length === 0 ? (
        <EmptyState
          icon="users"
          title="No one to pay in this period"
          description="People need a salary or hourly rate on this pay schedule. Hourly people also need approved timesheets in the period."
          action={manage && draft ? <Button href={ctx.href("people")} variant="secondary">Go to people</Button> : undefined}
        />
      ) : null}
      {slips.map((s) => (
        <Section
          key={s.id}
          title={s.personName}
          description={`${s.hours !== null ? `${hoursLabel(s.hours)} · ` : ""}Gross ${money(s.gross, ccy)} · Net ${money(s.net, ccy)}`}
          actions={!draft ? <a className="inline-flex h-10 items-center text-sm text-accent hover:underline" href={apiHref(ctx, "payslip-pdf", s.id)} target="_blank" rel="noopener">Payslip PDF</a> : manage ? <OpButton ws={ws} op="payroll.remove_slip" fields={{ id: s.id }} label="Remove" size="sm" variant="ghost" danger confirm={`Take ${s.personName} out of this run?`} /> : undefined}
        >
          {draft && manage ? (
            <OpForm ws={ws} op="payroll.update_slip" fields={{ id: s.id }} submitLabel="Save payslip" submitVariant="secondary">
              <Field label="Gross pay" htmlFor={`g-${s.id}`}><Input name="gross" inputMode="decimal" defaultValue={majorString(s.gross, ccy)} className="h-10 @sm/main:w-48" /></Field>
              <div className="grid grid-cols-1 gap-4 @md/main:grid-cols-2">
                {(["deductions", "employerCosts"] as const).map((prefix) => (
                  <fieldset key={prefix} className="flex flex-col gap-2">
                    <legend className="mb-1 text-sm font-medium">{prefix === "deductions" ? "Deductions" : "Employer costs"}</legend>
                    {[...s[prefix], null, ...(s[prefix].length ? [] : [null])].map((r, k) => (
                      <div key={k} className="grid grid-cols-[1fr_8rem] gap-2">
                        <Input name={`${prefix}_label_${k}`} defaultValue={r?.label ?? ""} aria-label="Name" placeholder={prefix === "deductions" ? "e.g. Income tax" : "e.g. Pension"} className="h-10" />
                        <Input name={`${prefix}_amount_${k}`} defaultValue={r ? majorString(r.amount, ccy) : ""} aria-label="Amount" inputMode="decimal" placeholder="0.00" className="h-10" />
                      </div>
                    ))}
                  </fieldset>
                ))}
              </div>
            </OpForm>
          ) : (
            <DetailList
              items={[
                ...s.deductions.map((d) => ({ label: d.label, value: `− ${money(d.amount, ccy)}` })),
                { label: "Net pay", value: money(s.net, ccy) },
                ...s.employerCosts.map((d) => ({ label: `${d.label} (employer)`, value: money(d.amount, ccy) })),
              ]}
            />
          )}
        </Section>
      ))}
      {draft && manage ? (
        <div className="flex flex-wrap gap-2">
          <OpButton ws={ws} op="payroll.refresh" fields={{ id: run.id }} label="Rebuild payslips" danger confirm="Rebuild every payslip from current pay details and approved hours? Your edits in this run are lost." />
          <OpButton ws={ws} op="payroll.delete" fields={{ id: run.id }} label="Delete draft" variant="danger" confirm="Delete this draft payroll run?" />
        </div>
      ) : null}
      {lines.length ? (
        <Section title="Recorded in your books" description="When you pay wages, record the payment from your bank account as a journal entry.">
          <ListTable
            columns={[{ header: "Account" }, { header: "Debit", align: "right" }, { header: "Credit", align: "right" }]}
            rows={lines.map((l, k) => ({ key: String(k), cells: [`${l.accountCode} ${l.accountName}${l.memo ? ` · ${l.memo}` : ""}`, l.debit ? money(l.debit, ccy) : "", l.credit ? money(l.credit, ccy) : ""] }))}
          />
        </Section>
      ) : null}
      {draft ? <Hint>Finalizing numbers the run, records wages in your books and makes each payslip available to the person.</Hint> : null}
    </Screen>
  );
}
