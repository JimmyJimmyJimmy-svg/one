/** Time off: my requests + balances + request form, approvals queue, team calendar, policies. */
import { Button, EmptyState, Field, Input, Select, Badge } from "@one/ui";
import type { ModuleContext, Sql } from "@one/contract";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { today, tx } from "../../server/util.ts";
import { ListTable, Screen, Section, sp, Stat, StatGrid, StatusBadge, FormGrid, Hint } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { dateLabel } from "../../ui/fmt.ts";
import { canApprove } from "../../domain/workflow.ts";
import { approverIds, daysLabel, daysWithin, monthBounds, monthGrid, weekdayName } from "./lib.ts";
import { balancesFor, listPolicies, managerPrincipal, myPerson, myReportIds, timeOffFor, toPerson, toTimeOff, type TimeOffRow } from "./data.ts";
import { TimeOffDates } from "./client.tsx";
import { CardItem, CardList, Check, Pills, peopleTabs } from "./shared.tsx";

const range = (r: { startDate: string; endDate: string }) => `${dateLabel(r.startDate)}${r.endDate !== r.startDate ? ` – ${dateLabel(r.endDate)}` : ""}`;

/** Pending requests the current principal may decide on, with whether self-approval blocks them. */
export async function timeOffQueue(sql: Sql, ctx: ModuleContext) {
  const all = ctx.can(PERM.timeoffApprove);
  const reportIds = all ? [] : await myReportIds(sql, ctx);
  if (!all && !reportIds.length) return [];
  const rows = await sql`select r.*, p.name as person_name, p.principal_id, p.manager_id, pol.name as policy_name from one_erp.timeoff_requests r
    join one_erp.people p on p.id = r.person_id join one_erp.timeoff_policies pol on pol.id = r.policy_id
    where r.workspace_id = ${ctx.workspace.id} and r.status = 'pending' ${all ? sql`` : sql`and r.person_id in ${sql(reportIds)}`}
    order by r.start_date limit 200`;
  const members = (await ctx.members()).map((m) => ({ id: m.principal.id, kind: m.principal.kind, roleId: m.roleId }));
  const out = [];
  for (const r of rows) {
    const req = toTimeOff(r);
    const person = toPerson({ ...r, id: r.person_id, name: r.person_name });
    const approvers = approverIds(members, await managerPrincipal(sql, ctx, person));
    const requester = person.principalId ?? req.createdBy ?? "";
    out.push({ req, personName: String(r.person_name), policyName: String(r.policy_name), selfBlocked: !canApprove(requester, ctx.principal.id, approvers.length) });
  }
  return out;
}

export async function timeOffPage({ ctx, searchParams }: PageArgs) {
  if (!ctx.can(PERM.timeoffRequest) && !ctx.can(PERM.timeoffApprove)) ctx.requirePermission(PERM.timeoffRequest);
  const now = await today(ctx);
  const view = sp(searchParams, "view") ?? "mine";
  const month = monthBounds(sp(searchParams, "month"), now);
  const data = await tx(ctx, async (sql) => {
    const me = await myPerson(sql, ctx);
    const queue = await timeOffQueue(sql, ctx);
    const policies = await listPolicies(sql, ctx);
    return {
      me,
      queue,
      policies,
      balances: me && view === "mine" ? await balancesFor(sql, ctx, me, now, policies) : [],
      mine: me && view === "mine" ? await timeOffFor(sql, ctx, me.id) : [],
      calendar: view === "calendar"
        ? await sql`select r.start_date, r.end_date, r.status, r.id, p.name from one_erp.timeoff_requests r join one_erp.people p on p.id = r.person_id
            where r.workspace_id = ${ctx.workspace.id} and r.status in ('approved','pending') and r.start_date <= ${month.end} and r.end_date >= ${month.start}
            order by r.start_date, lower(p.name)`
        : [],
    };
  });
  const base = ctx.href("people", "time-off");
  const policyNames = new Map(data.policies.map((p) => [p.id, p.name]));
  const pills = [
    { label: "My time off", href: base, active: view === "mine" },
    ...(ctx.can(PERM.timeoffApprove) || data.queue.length ? [{ label: "To approve", href: `${base}?view=approve`, active: view === "approve", count: data.queue.length }] : []),
    { label: "Team calendar", href: `${base}?view=calendar`, active: view === "calendar" },
  ];
  const ws = ctx.workspace.slug;
  return (
    <Screen
      title="Time off"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Time off" }]}
      tabs={peopleTabs(ctx, "time-off", { linked: !!data.me })}
      actions={ctx.can(PERM.peopleManage) ? <Button href={ctx.href("people", "time-off", "policies")} variant="secondary" icon="settings">Policies</Button> : undefined}
    >
      <Pills items={pills} />
      {view === "mine" ? (
        !data.me ? (
          <EmptyState
            icon="user"
            title="Your account isn't linked to a person yet"
            description="Time off is booked against your record in the directory."
            action={ctx.can(PERM.peopleManage) ? <Button href={`${ctx.href("people", "new")}?member=${ctx.principal.id}`}>Add yourself</Button> : undefined}
          />
        ) : (
          <>
            <StatGrid>
              {data.balances.map((b) => (
                <Stat key={b.policy.id} label={`${b.policy.name} left`} value={daysLabel(b.balance.available)} hint={`${b.balance.used} used · ${b.balance.pending} pending${b.balance.carriedOver ? ` · ${b.balance.carriedOver} carried over` : ""}`} />
              ))}
            </StatGrid>
            <Section title="Request time off">
              <OpForm ws={ws} op="timeoff.request" submitLabel="Send request" resetOnSuccess>
                {data.policies.length > 1 ? (
                  <Field label="Type" htmlFor="policyId">
                    <Select name="policyId" options={data.policies.map((p) => ({ value: p.id, label: p.name }))} defaultValue={data.policies.find((p) => p.isDefault)?.id} className="[&_select]:h-10" />
                  </Field>
                ) : data.policies[0] ? <input type="hidden" name="policyId" value={data.policies[0].id} /> : null}
                <TimeOffDates defaultStart={now} />
                <Field label="Note (optional)" htmlFor="to-note"><Input name="note" maxLength={1000} className="h-10" placeholder="Anything your approver should know" /></Field>
              </OpForm>
            </Section>
            <Section title="My requests">
              <ListTable
                columns={[{ header: "Dates" }, { header: "Type" }, { header: "Status" }, { header: "" }, { header: "Days", align: "right" }]}
                rows={data.mine.map((r) => ({
                  key: r.id,
                  cells: [
                    range(r),
                    policyNames.get(r.policyId) ?? "—",
                    <span key="s" className="inline-flex flex-col items-end gap-0.5 @lg/main:items-start"><StatusBadge status={r.status} label={r.status === "rejected" ? "Declined" : undefined} />{r.decisionNote ? <span className="text-xs text-muted">{r.decisionNote}</span> : null}</span>,
                    (r.status === "pending" || (r.status === "approved" && r.startDate > now)) ? <OpButton key="c" ws={ws} op="timeoff.cancel" fields={{ id: r.id }} label="Cancel" size="sm" variant="ghost" confirm="Cancel this time off?" /> : null,
                    String(r.days),
                  ],
                }))}
                empty={<EmptyState icon="calendar" title="No requests yet" description="Use the form above to book time off." />}
              />
            </Section>
          </>
        )
      ) : null}
      {view === "approve" ? <Queue ctx={ctx} queue={data.queue} /> : null}
      {view === "calendar" ? <Calendar ctx={ctx} month={month} rows={data.calendar} /> : null}
    </Screen>
  );
}

function Queue({ ctx, queue }: { ctx: ModuleContext; queue: { req: TimeOffRow; personName: string; policyName: string; selfBlocked: boolean }[] }) {
  if (!queue.length) return <EmptyState icon="circle-check" title="Nothing waiting for you" description="New time-off requests from your team show up here." />;
  const ws = ctx.workspace.slug;
  return (
    <CardList>
      {queue.map(({ req, personName, policyName, selfBlocked }) => (
        <CardItem key={req.id}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium">{personName}</div>
              <div className="text-sm text-muted">{range(req)} · {daysLabel(req.days)} · {policyName}</div>
              {req.note ? <div className="mt-1 text-sm">“{req.note}”</div> : null}
            </div>
            <StatusBadge status="pending" />
          </div>
          {selfBlocked ? (
            <Hint>This is your own request. Another approver needs to decide on it.</Hint>
          ) : (
            <div className="flex flex-wrap items-start gap-2">
              <OpButton ws={ws} op="timeoff.approve" fields={{ id: req.id }} label="Approve" variant="primary" />
              <details className="group">
                <summary className="inline-flex h-10 max-lg:h-11 cursor-pointer list-none items-center rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">Decline…</summary>
                <div className="mt-2 w-full max-w-sm">
                  <OpForm ws={ws} op="timeoff.reject" fields={{ id: req.id }} submitLabel="Decline request" submitVariant="danger">
                    <Field label="Reason (sent to them)" htmlFor={`note-${req.id}`}><Input name="note" className="h-10" /></Field>
                  </OpForm>
                </div>
              </details>
            </div>
          )}
        </CardItem>
      ))}
    </CardList>
  );
}

function Calendar({ ctx, month, rows }: { ctx: ModuleContext; month: ReturnType<typeof monthBounds>; rows: Record<string, unknown>[] }) {
  const base = `${ctx.href("people", "time-off")}?view=calendar`;
  const label = new Date(`${month.start}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const items = rows.map((r) => {
    const startDate = r.start_date instanceof Date ? r.start_date.toISOString().slice(0, 10) : String(r.start_date).slice(0, 10);
    const endDate = r.end_date instanceof Date ? r.end_date.toISOString().slice(0, 10) : String(r.end_date).slice(0, 10);
    return { id: String(r.id), name: String(r.name), status: String(r.status), startDate, endDate };
  });
  const byDay = new Map<string, { name: string; pending: boolean }[]>();
  for (const it of items) for (const d of daysWithin(it.startDate, it.endDate, month.start, month.end)) byDay.set(d, [...(byDay.get(d) ?? []), { name: it.name, pending: it.status === "pending" }]);
  return (
    <Section
      title={`Who's off in ${label}`}
      actions={
        <div className="flex gap-2">
          <Button href={`${base}&month=${month.prev}`} variant="secondary" icon="chevron-left" aria-label="Previous month" />
          <Button href={`${base}&month=${month.next}`} variant="secondary" icon="chevron-right" aria-label="Next month" />
        </div>
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted">No one is off this month.</p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border @md/main:hidden">
            {items.map((it) => (
              <li key={it.id} className="flex min-h-14 items-center justify-between gap-3 py-3 text-sm">
                <span className="font-medium">{it.name}</span>
                <span className="flex items-center gap-2 text-muted">{range(it)} {it.status === "pending" ? <Badge tone="warning">Pending</Badge> : null}</span>
              </li>
            ))}
          </ul>
          <div className="hidden @md/main:block">
            <div className="grid grid-cols-7 gap-px overflow-hidden rounded-[16px] bg-border text-xs">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="bg-subtle px-2 py-1 font-medium text-muted">{d}</div>)}
              {monthGrid(month.start, month.end).flat().map((d, k) => (
                <div key={k} className={`min-h-20 bg-surface p-1.5 ${d ? "" : "bg-subtle/50"}`}>
                  {d ? (
                    <>
                      <div className={`mb-1 ${["Sat", "Sun"].includes(weekdayName(d)) ? "text-faint" : "text-muted"}`}>{Number(d.slice(8))}</div>
                      {(byDay.get(d) ?? []).map((o, j) => (
                        <div key={j} className={`mb-0.5 truncate rounded px-1 ${o.pending ? "bg-warning-soft text-warning" : "bg-accent-soft text-accent"}`} title={o.pending ? `${o.name} (pending)` : o.name}>{o.name}</div>
                      ))}
                    </>
                  ) : null}
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted">Pending requests are shown in amber.</p>
          </div>
        </>
      )}
    </Section>
  );
}

/* ───────────── policies ───────────── */

export async function policiesPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.peopleManage);
  const policies = await tx(ctx, (sql) => listPolicies(sql, ctx));
  const ws = ctx.workspace.slug;
  return (
    <Screen title="Time-off policies" width="narrow" breadcrumbs={[{ label: "Time off", href: ctx.href("people", "time-off") }, { label: "Policies" }]}>
      <Hint>Days build up month by month through the year. Unused days carry into next year up to the limit you set.</Hint>
      {policies.map((p) => (
        <Section key={p.id} title={p.name} actions={p.isDefault ? <Badge tone="accent">Default</Badge> : <OpButton ws={ws} op="timeoff_policy.archive" fields={{ id: p.id }} label="Retire" size="sm" variant="ghost" confirm={`Retire ${p.name}? Existing requests stay.`} />}>
          <OpForm ws={ws} op="timeoff_policy.save" fields={{ id: p.id }} submitLabel="Save" submitVariant="secondary">
            <PolicyFields p={p} />
          </OpForm>
        </Section>
      ))}
      <Section title="Add a policy">
        <OpForm ws={ws} op="timeoff_policy.save" submitLabel="Add policy" resetOnSuccess>
          <PolicyFields />
        </OpForm>
      </Section>
    </Screen>
  );
}

function PolicyFields({ p }: { p?: { id: string; name: string; daysPerYear: number; carryOverMax: number | null; allowNegative?: boolean; isDefault: boolean } }) {
  const k = p?.id ?? "new";
  return (
    <>
      <FormGrid>
        <Field label="Name" htmlFor={`pn-${k}`}><Input name="name" required defaultValue={p?.name ?? ""} placeholder="e.g. Sick leave" className="h-10" /></Field>
        <Field label="Days per year" htmlFor={`pd-${k}`}><Input name="daysPerYear" required inputMode="decimal" defaultValue={p ? String(p.daysPerYear) : ""} className="h-10" /></Field>
        <Field label="Most days carried into next year" htmlFor={`pc-${k}`} hint="Leave empty for no limit."><Input name="carryOverMax" inputMode="decimal" defaultValue={p?.carryOverMax ?? ""} className="h-10" /></Field>
      </FormGrid>
      <div className="flex flex-wrap gap-x-6">
        <Check name="allowNegative" label="Allow booking more than is available" defaultChecked={p?.allowNegative} />
        <Check name="isDefault" label="Default for new requests" defaultChecked={p?.isDefault} />
      </div>
    </>
  );
}
