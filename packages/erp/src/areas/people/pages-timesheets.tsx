/** Timesheets: my weekly sheet, approvals queue, billable hours not yet invoiced. */
import { Button, EmptyState, Field, Input, Select, Badge } from "@one/ui";
import type { ModuleContext, Sql } from "@one/contract";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { today, tx } from "../../server/util.ts";
import { partyOptions } from "../../server/editor.ts";
import { ListTable, Screen, Section, sp, StatusBadge, Hint } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { dateLabel } from "../../ui/fmt.ts";
import { addDays } from "../../domain/dates.ts";
import { timesheetTotals } from "../../domain/people.ts";
import { canApprove } from "../../domain/workflow.ts";
import { approverIds, hoursLabel, weekDays, weekdayName, weekParam } from "./lib.ts";
import { entriesFor, managerPrincipal, myPerson, myReportIds, toPerson, toTimesheet, unbilledByCustomer, type EntryRow, type TimesheetRow } from "./data.ts";
import { CardItem, CardList, Check, Pills, peopleTabs } from "./shared.tsx";

export async function timesheetQueue(sql: Sql, ctx: ModuleContext) {
  const all = ctx.can(PERM.timesheetApprove);
  const reportIds = all ? [] : await myReportIds(sql, ctx);
  if (!all && !reportIds.length) return [];
  const rows = await sql`select t.*, p.name as person_name, p.principal_id, p.manager_id from one_erp.timesheets t join one_erp.people p on p.id = t.person_id
    where t.workspace_id = ${ctx.workspace.id} and t.status = 'submitted' ${all ? sql`` : sql`and t.person_id in ${sql(reportIds)}`}
    order by t.week_start, lower(p.name) limit 200`;
  const members = (await ctx.members()).map((m) => ({ id: m.principal.id, kind: m.principal.kind, roleId: m.roleId }));
  const out = [];
  for (const r of rows) {
    const sheet = toTimesheet(r);
    const person = toPerson({ ...r, id: r.person_id, name: r.person_name });
    const approvers = approverIds(members, await managerPrincipal(sql, ctx, person));
    out.push({ sheet, personName: String(r.person_name), entries: await entriesFor(sql, ctx, sheet.id), selfBlocked: !canApprove(person.principalId ?? "", ctx.principal.id, approvers.length) });
  }
  return out;
}

const weekLabel = (w: string) => `${dateLabel(w)} – ${dateLabel(addDays(w, 6))}`;

export async function timesheetsPage({ ctx, searchParams }: PageArgs) {
  if (!ctx.can(PERM.timesheetSubmit) && !ctx.can(PERM.timesheetApprove)) ctx.requirePermission(PERM.timesheetSubmit);
  const now = await today(ctx);
  const view = sp(searchParams, "view") ?? "mine";
  const week = weekParam(sp(searchParams, "week"), now);
  const seeBillable = ctx.can(PERM.invoiceView) || ctx.can(PERM.timesheetApprove);
  const data = await tx(ctx, async (sql) => {
    const me = await myPerson(sql, ctx);
    let sheet: TimesheetRow | null = null;
    let entries: EntryRow[] = [];
    if (me && view === "mine") {
      const [s] = await sql`select * from one_erp.timesheets where workspace_id = ${ctx.workspace.id} and person_id = ${me.id} and week_start = ${week}`;
      if (s) {
        sheet = toTimesheet(s);
        entries = await entriesFor(sql, ctx, sheet.id);
      }
    }
    return {
      me,
      sheet,
      entries,
      queue: await timesheetQueue(sql, ctx),
      customers: me && view === "mine" ? await partyOptions(sql, ctx, "customer") : [],
      billable: view === "billable" && seeBillable ? await unbilledByCustomer(sql, ctx) : [],
    };
  });
  const base = ctx.href("people", "timesheets");
  const pills = [
    { label: "My week", href: base, active: view === "mine" },
    ...(ctx.can(PERM.timesheetApprove) || data.queue.length ? [{ label: "To approve", href: `${base}?view=approve`, active: view === "approve", count: data.queue.length }] : []),
    ...(seeBillable ? [{ label: "Billable hours", href: `${base}?view=billable`, active: view === "billable" }] : []),
  ];
  return (
    <Screen title="Timesheets" breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Timesheets" }]} tabs={peopleTabs(ctx, "timesheets", { linked: !!data.me })}>
      <Pills items={pills} />
      {view === "mine" ? <MyWeek ctx={ctx} week={week} now={now} {...data} /> : null}
      {view === "approve" ? <Queue ctx={ctx} queue={data.queue} /> : null}
      {view === "billable" && seeBillable ? (
        <Section title="Billable, not invoiced" description="Approved billable hours that are not on an invoice yet.">
          <ListTable
            columns={[{ header: "Customer" }, { header: "Entries", hideOnMobile: true }, { header: "" }, { header: "Hours", align: "right" }]}
            rows={data.billable.map((b) => ({
              key: b.partyId,
              cells: [b.partyName, String(b.entries), ctx.can(PERM.invoiceManage) ? <Button key="i" href={ctx.href("invoices", "customers", b.partyId)} size="sm" variant="secondary">Create invoice</Button> : null, hoursLabel(b.hours)],
            }))}
            empty={<EmptyState icon="clock" title="No billable hours waiting" description="Approved billable hours appear here until they are invoiced." />}
          />
        </Section>
      ) : null}
    </Screen>
  );
}

function MyWeek({ ctx, week, now, me, sheet, entries, customers }: { ctx: ModuleContext; week: string; now: string; me: { id: string } | null; sheet: TimesheetRow | null; entries: EntryRow[]; customers: { value: string; label: string }[] }) {
  if (!me)
    return (
      // On a white card, not bg-subtle straight on the grey page (as invoices empty, E12).
      <div className="rounded-lg bg-surface p-2 shadow-card [&_p]:[text-wrap:balance]">
      <EmptyState
        icon="user"
        title="Your account isn't linked to a person yet"
        description="Timesheets are kept on your record in the directory."
        action={ctx.can(PERM.peopleManage) ? <Button href={`${ctx.href("people", "new")}?member=${ctx.principal.id}`}>Add yourself</Button> : undefined}
      />
      </div>
    );
  const ws = ctx.workspace.slug;
  const base = ctx.href("people", "timesheets");
  const status = sheet?.status ?? "draft";
  const editable = status === "draft" || status === "rejected";
  const totals = timesheetTotals(entries.map((e) => ({ id: e.id, date: e.date, hours: e.hours, billable: e.billable, partyId: e.partyId, invoicedLineId: e.invoicedLineId })));
  const days = weekDays(week);
  const thisWeek = weekParam(undefined, now);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button href={`${base}?week=${addDays(week, -7)}`} variant="secondary" icon="chevron-left" aria-label="Previous week" className="h-10 w-10" />
          <div className="text-sm font-medium">{weekLabel(week)}</div>
          <Button href={`${base}?week=${addDays(week, 7)}`} variant="secondary" icon="chevron-right" aria-label="Next week" className="h-10 w-10" />
          {week !== thisWeek ? <Button href={base} variant="ghost">This week</Button> : null}
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={status} label={status === "draft" ? "Not sent" : status === "rejected" ? "Sent back" : undefined} />
          <span className="text-sm tabular-nums text-muted">{hoursLabel(totals.total)} total · {hoursLabel(totals.billable)} billable</span>
        </div>
      </div>
      {status === "rejected" && sheet?.decisionNote ? <p className="rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">Sent back: {sheet.decisionNote}</p> : null}
      <div className="rounded-lg bg-surface p-1.5 shadow-card">
        <ul className="divide-y divide-border">
          {days.map((d) => {
            const dayEntries = entries.filter((e) => e.date === d);
            const dayTotal = dayEntries.reduce((a, e) => a + e.hours, 0);
            return (
              <li key={d} className="flex min-h-14 flex-col justify-center gap-1 px-3.5 py-3" data-day={d}>
                <div className="flex items-center justify-between text-sm">
                  <span className={d === now ? "font-semibold text-accent" : "font-medium"}>{weekdayName(d, "long")} <span className="font-normal text-muted">{dateLabel(d)}</span></span>
                  <span className="tabular-nums text-muted">{dayTotal ? hoursLabel(dayTotal) : "—"}</span>
                </div>
                {dayEntries.map((e) => (
                  <div key={e.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="tabular-nums">{hoursLabel(e.hours)}</span>
                      {e.billable ? <Badge tone="accent">Billable{e.partyName ? `: ${e.partyName}` : ""}</Badge> : e.partyName ? <Badge>{e.partyName}</Badge> : null}
                      {e.invoicedLineId ? <Badge tone="success">Invoiced</Badge> : null}
                      <span className="min-w-0 break-words text-muted">{e.description}</span>
                    </span>
                    {editable ? <OpButton ws={ws} op="timesheet.remove_entry" fields={{ id: e.id }} label="Remove" size="sm" variant="ghost" /> : null}
                  </div>
                ))}
              </li>
            );
          })}
        </ul>
      </div>
      {editable ? (
        <Section title="Add hours">
          <OpForm ws={ws} op="timesheet.add_entry" submitLabel="Add hours" resetOnSuccess>
            <div className="grid grid-cols-1 gap-4 @sm/main:grid-cols-[minmax(12.5rem,max-content)_7rem_1fr]">
              <Field label="Day" htmlFor="ts-day"><Select name="date" options={days.map((d) => ({ value: d, label: `${weekdayName(d)} ${dateLabel(d)}` }))} defaultValue={days.includes(now) ? now : days[0]} className="[&_select]:h-10 max-lg:[&_select]:h-11" /></Field>
              <Field label="Hours" htmlFor="ts-hours"><Input name="hours" required inputMode="decimal" placeholder="7.5" className="h-10 max-lg:h-11" /></Field>
              <Field label="What did you work on?" htmlFor="ts-desc"><Input name="description" maxLength={500} className="h-10 max-lg:h-11" /></Field>
            </div>
            <div className="grid grid-cols-1 items-end gap-4 @sm/main:grid-cols-[1fr_1fr]">
              <Field label="Customer (optional)" htmlFor="ts-party"><Select name="partyId" options={[{ value: "", label: "No customer" }, ...customers]} className="[&_select]:h-10 max-lg:[&_select]:h-11" /></Field>
              <Check name="billable" label="Bill this time to the customer" />
            </div>
          </OpForm>
        </Section>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {sheet && editable && entries.length ? <OpButton ws={ws} op="timesheet.submit" fields={{ id: sheet.id }} label="Submit for approval" variant="primary" /> : null}
        {sheet && status === "submitted" ? <OpButton ws={ws} op="timesheet.reopen" fields={{ id: sheet.id }} label="Withdraw to edit" /> : null}
      </div>
      {status === "approved" ? <Hint>This week is approved. Billable hours go on the customer's next invoice.</Hint> : null}
    </>
  );
}

function Queue({ ctx, queue }: { ctx: ModuleContext; queue: Awaited<ReturnType<typeof timesheetQueue>> }) {
  if (!queue.length) return <EmptyState icon="circle-check" title="Nothing waiting for you" description="Submitted timesheets from your team show up here." />;
  const ws = ctx.workspace.slug;
  return (
    <CardList>
      {queue.map(({ sheet, personName, entries, selfBlocked }) => {
        const t = timesheetTotals(entries.map((e) => ({ id: e.id, date: e.date, hours: e.hours, billable: e.billable, partyId: e.partyId })));
        return (
          <CardItem key={sheet.id}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="font-medium">{personName}</div>
                <div className="text-sm text-muted">Week of {weekLabel(sheet.weekStart)} · {hoursLabel(t.total)} ({hoursLabel(t.billable)} billable)</div>
              </div>
              <StatusBadge status="submitted" />
            </div>
            <ul className="flex flex-col gap-0.5 text-sm text-muted">
              {entries.map((e) => (
                <li key={e.id}>{weekdayName(e.date)} {hoursLabel(e.hours)}{e.partyName ? ` · ${e.partyName}` : ""}{e.billable ? " (billable)" : ""}{e.description ? ` · ${e.description}` : ""}</li>
              ))}
            </ul>
            {selfBlocked ? (
              <Hint>This is your own timesheet. Another approver needs to decide on it.</Hint>
            ) : (
              <div className="flex flex-wrap items-start gap-2">
                <OpButton ws={ws} op="timesheet.approve" fields={{ id: sheet.id }} label="Approve" variant="primary" />
                <details>
                  <summary className="inline-flex h-10 max-lg:h-11 cursor-pointer list-none items-center rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">Send back…</summary>
                  <div className="mt-2 w-full max-w-sm">
                    <OpForm ws={ws} op="timesheet.reject" fields={{ id: sheet.id }} submitLabel="Send back" submitVariant="danger">
                      <Field label="What needs fixing?" htmlFor={`tsn-${sheet.id}`}><Input name="note" className="h-10" /></Field>
                    </OpForm>
                  </div>
                </details>
              </div>
            )}
          </CardItem>
        );
      })}
    </CardList>
  );
}
