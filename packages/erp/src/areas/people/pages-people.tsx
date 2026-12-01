/** People directory, profile, add/edit form, my payslips. */
import Link from "next/link";
import { Button, EmptyState, NotFoundState, Field, Input, Select, Textarea, Badge } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { day, NotFoundError, today, tx } from "../../server/util.ts";
import { getBooks } from "../../server/books.ts";
import { DetailList, FormGrid, Hint, ListTable, Screen, SearchBar, Section, sp, Stat, StatGrid, StatusBadge } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { dateLabel, majorString, money } from "../../ui/fmt.ts";
import { balancesFor, directoryData, getPerson, listPeople, maySeeWork, myPerson, timeOffFor, toRun, toSlip, toTimesheet, type Person } from "./data.ts";
import { daysLabel, EMPLOYMENT_TYPES, hoursLabel, isFormer, labelOf, PAY_FREQUENCIES, PAY_TYPES, standingValue, type CostRow } from "./lib.ts";
import { apiHref, peopleTabs } from "./shared.tsx";

/* ───────────── directory ───────────── */

/** Words shown only in the two-line phone row (the table header already says it on md+). */
const onPhone = (t: string) => <span className="@lg/main:hidden">{t} </span>;

export async function directoryPage({ ctx, rest, searchParams }: PageArgs) {
  if (rest[0] && rest[1] === "edit") return personFormPage({ ctx, rest: [rest[0]], searchParams });
  if (rest[0]) return profilePage({ ctx, rest, searchParams });
  ctx.requirePermission(PERM.peopleView);
  const status = sp(searchParams, "status") === "former" ? "former" : "active";
  const q = sp(searchParams, "q") ?? "";
  const manage = ctx.can(PERM.peopleManage);
  // today and members are core reads: start them before the transaction so they overlap it
  const pre = Promise.all([today(ctx), manage ? ctx.members() : Promise.resolve([])]);
  pre.catch(() => {});
  const todayP = pre.then(([t]) => t);
  todayP.catch(() => {});
  const { people, me, all } = await tx(ctx, (sql) => directoryData(sql, ctx, { status, q, today: todayP }));
  const [, members] = await pre;
  const names = new Map(all.map((p) => [p.id, p.name]));
  const linked = new Set(all.map((p) => p.principalId).filter(Boolean));
  const unlinked = members.filter((m) => m.principal.kind === "user" && !linked.has(m.principal.id));
  const base = ctx.href("people");
  return (
    <Screen
      title="People"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "People" }]}
      description="Everyone who works with you, who they report to, and how to reach them."
      tabs={peopleTabs(ctx, status === "former" ? "former" : "directory", { linked: !!me, q })}
      actions={manage ? <Button href={ctx.href("people", "new")} icon="plus">Add person</Button> : undefined}
    >
      <SearchBar action={base} q={q} keep={{ status: status === "former" ? "former" : undefined }} placeholder="Search name, title, department" label="Search people" />
      <ListTable
        columns={[{ header: "Name" }, { header: "Title" }, { header: "Department" }, { header: "Manager", hideOnMobile: true }, { header: "Email", hideOnMobile: true }, { header: "Type" }]}
        rows={people.map((p) => ({
          key: p.id,
          href: ctx.href("people", p.id),
          cells: [p.name, p.jobTitle || null, p.department || null, p.managerId && names.get(p.managerId) ? <span key="m">{onPhone("Reports to")}{names.get(p.managerId)}</span> : null, p.email ? <span key="e" className="break-all">{p.email}</span> : null, labelOf(EMPLOYMENT_TYPES, p.employmentType)],
        }))}
        empty={
          <EmptyState
            icon="users"
            title={q ? "No one matches that search" : status === "former" ? "No former people" : "No one here yet"}
            description={q ? undefined : status === "former" ? "People show here after their end date passes or they're archived." : "Add the people who work with you to track time off, timesheets and pay."}
            action={manage && !q && status === "active" ? <Button href={ctx.href("people", "new")} icon="plus">Add person</Button> : undefined}
          />
        }
      />
      {manage && unlinked.length ? (
        <Section title="Members not in the directory" description="People who can sign in to this workspace but have no record here yet.">
          <ul className="flex flex-col divide-y divide-border">
            {unlinked.map((m) => (
              <li key={m.principal.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 truncate text-sm">
                  {m.principal.name} <span className="text-muted">{m.principal.email}</span>
                </span>
                <Button href={`${ctx.href("people", "new")}?member=${m.principal.id}`} variant="secondary" size="md">Add as person</Button>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </Screen>
  );
}

/* ───────────── profile ───────────── */

async function profilePage({ ctx, rest, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.peopleView);
  const manage = ctx.can(PERM.peopleManage);
  const now = await today(ctx);
  const tab = sp(searchParams, "tab") ?? "overview";
  const data = await tx(ctx, async (sql) => {
    let person: Person;
    try {
      person = await getPerson(sql, ctx, rest[0]!);
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
    const [mgr] = person.managerId ? await sql`select id, name from one_erp.people where workspace_id = ${ctx.workspace.id} and id = ${person.managerId}` : [];
    const reports = await sql`select id, name, job_title from one_erp.people where workspace_id = ${ctx.workspace.id} and manager_id = ${person.id} and archived_at is null order by lower(name)`;
    const seeTimeOff = await maySeeWork(sql, ctx, person, "timeoff");
    const seeSheets = await maySeeWork(sql, ctx, person, "timesheet");
    const isMe = person.principalId === ctx.principal.id;
    const out = {
      person, mgr, reports, seeTimeOff, seeSheets, isMe,
      balances: tab === "time-off" && seeTimeOff ? await balancesFor(sql, ctx, person, now) : [],
      requests: tab === "time-off" && seeTimeOff ? await timeOffFor(sql, ctx, person.id) : [],
      policies: new Map((await sql`select id, name from one_erp.timeoff_policies where workspace_id = ${ctx.workspace.id}`).map((r) => [String(r.id), String(r.name)])),
      sheets: tab === "timesheets" && seeSheets
        ? (await sql`select t.*, coalesce(sum(e.hours), 0) as hours from one_erp.timesheets t left join one_erp.timesheet_entries e on e.timesheet_id = t.id
            where t.workspace_id = ${ctx.workspace.id} and t.person_id = ${person.id} group by t.id order by t.week_start desc limit 52`).map((r) => ({ ...toTimesheet(r), hours: Number(r.hours) }))
        : [],
      slips: tab === "pay" && manage
        ? (await sql`select s.*, r.number, r.period_start, r.period_end, r.pay_date, r.status as run_status from one_erp.payslips s join one_erp.payroll_runs r on r.id = s.run_id
            where s.workspace_id = ${ctx.workspace.id} and s.person_id = ${person.id} order by r.period_end desc limit 60`).map((r) => ({ slip: toSlip(r), number: r.number as string | null, start: day(r.period_start), end: day(r.period_end), status: String(r.run_status) }))
        : [],
    };
    return out;
  });
  if (!data) return <NotFoundState icon="search" title="This person doesn't exist" action={<Button href={ctx.href("people")}>Back to people</Button>} />;
  const { person: p, mgr, reports, seeTimeOff, seeSheets, isMe } = data;
  const former = isFormer(p, now);
  const members = manage && p.principalId ? await ctx.members() : [];
  const member = members.find((m) => m.principal.id === p.principalId);
  const tabs = [{ label: "Overview", href: ctx.href("people", p.id), active: tab === "overview" }];
  if (seeTimeOff) tabs.push({ label: "Time off", href: `${ctx.href("people", p.id)}?tab=time-off`, active: tab === "time-off" });
  if (seeSheets) tabs.push({ label: "Timesheets", href: `${ctx.href("people", p.id)}?tab=timesheets`, active: tab === "timesheets" });
  if (manage) tabs.push({ label: "Pay", href: `${ctx.href("people", p.id)}?tab=pay`, active: tab === "pay" });
  const ccy = p.payCurrency ?? "USD";
  return (
    <Screen
      title={p.name}
      description={[p.jobTitle, p.department].filter(Boolean).join(" · ") || undefined}
      breadcrumbs={[{ label: "People", href: ctx.href("people") }, { label: p.name }]}
      tabs={tabs}
      actions={manage ? <Button href={ctx.href("people", p.id, "edit")} icon="pencil">Edit</Button> : isMe ? <Button href={ctx.href("people", "time-off")} variant="secondary">Request time off</Button> : undefined}
    >
      {former ? <p className="rounded-lg bg-surface px-5 py-4 text-sm text-muted shadow-card">{p.name} left{p.endDate ? ` on ${dateLabel(p.endDate)}` : ""}.</p> : null}
      {tab === "overview" ? (
        <>
          <Section title="Details">
            <DetailList
              items={[
                { label: "Title", value: p.jobTitle || "—" },
                { label: "Department", value: p.department || "—" },
                { label: "Manager", value: mgr ? <Link className="text-accent hover:underline" href={ctx.href("people", String(mgr.id))}>{String(mgr.name)}</Link> : "—" },
                { label: "Type", value: labelOf(EMPLOYMENT_TYPES, p.employmentType) },
                { label: "Email", value: p.email ? <a className="text-accent hover:underline" href={`mailto:${p.email}`}>{p.email}</a> : "—" },
                { label: "Phone", value: p.phone || "—" },
                { label: "Started", value: dateLabel(p.startDate) },
                ...(p.endDate ? [{ label: "Last day", value: dateLabel(p.endDate) }] : []),
                ...(manage ? [{ label: "Signs in as", value: member ? `${member.principal.name}${member.principal.email ? ` (${member.principal.email})` : ""}` : "Not linked to a member" }] : []),
              ]}
            />
          </Section>
          {reports.length ? (
            <Section title="Reports to them">
              <ul className="flex flex-col gap-1 text-sm">
                {reports.map((r) => (
                  <li key={String(r.id)}>
                    <Link className="text-accent hover:underline" href={ctx.href("people", String(r.id))}>{String(r.name)}</Link>
                    {r.job_title ? <span className="text-muted"> · {String(r.job_title)}</span> : null}
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {manage ? (
            <Section title="Private details" description="Only people who manage HR records can see this.">
              <DetailList
                items={[
                  { label: "Home address", value: p.sensitive.address || "—" },
                  { label: "Bank details", value: p.sensitive.bankDetails || "—" },
                  { label: "Emergency contact", value: p.sensitive.emergencyContact || "—" },
                  { label: "Notes", value: p.sensitive.notes || "—" },
                ]}
              />
              <div className="mt-4 flex flex-wrap gap-2">
                {p.archivedAt ? (
                  <OpButton ws={ctx.workspace.slug} op="person.archive" fields={{ id: p.id, restore: "true" }} label="Restore" />
                ) : (
                  <OpButton ws={ctx.workspace.slug} op="person.archive" fields={{ id: p.id }} label="Mark as left" variant="danger" confirm={`Move ${p.name} to former people? Their records stay.`} />
                )}
              </div>
            </Section>
          ) : null}
        </>
      ) : null}
      {tab === "time-off" && seeTimeOff ? (
        <>
          <StatGrid>
            {data.balances.map((b) => (
              <Stat key={b.policy.id} label={`${b.policy.name} left`} value={daysLabel(b.balance.available)} hint={`${b.balance.used} used · ${b.balance.pending} pending`} />
            ))}
          </StatGrid>
          <ListTable
            columns={[{ header: "Dates" }, { header: "Type" }, { header: "Status" }, { header: "Days", align: "right" }]}
            rows={data.requests.map((r) => ({
              key: r.id,
              cells: [
                `${dateLabel(r.startDate)}${r.endDate !== r.startDate ? ` – ${dateLabel(r.endDate)}` : ""}`,
                data.policies.get(r.policyId) ?? "—",
                <StatusBadge key="s" status={r.status} label={r.status === "rejected" ? "Declined" : undefined} />,
                String(r.days),
              ],
            }))}
            empty={<EmptyState icon="calendar" title="No time off yet" />}
          />
        </>
      ) : null}
      {tab === "timesheets" && seeSheets ? (
        <ListTable
          columns={[{ header: "Week of" }, { header: "Status" }, { header: "Hours", align: "right" }]}
          rows={data.sheets.map((s) => ({ key: s.id, href: isMe ? `${ctx.href("people", "timesheets")}?week=${s.weekStart}` : undefined, cells: [dateLabel(s.weekStart), <StatusBadge key="s" status={s.status} label={s.status === "rejected" ? "Sent back" : undefined} />, hoursLabel(s.hours)] }))}
          empty={<EmptyState icon="clock" title="No timesheets yet" />}
        />
      ) : null}
      {tab === "pay" && manage ? (
        <>
          <Section title="Pay" actions={<Button href={ctx.href("people", p.id, "edit")} variant="secondary" size="sm">Change</Button>}>
            <DetailList
              items={[
                { label: "Paid", value: labelOf(PAY_TYPES, p.payType) },
                ...(p.payType !== "none"
                  ? [
                      { label: p.payType === "salary" ? "Salary per year" : "Hourly rate", value: money(p.payRate, ccy) },
                      { label: "Pay schedule", value: labelOf(PAY_FREQUENCIES, p.payFrequency) },
                    ]
                  : []),
                { label: "Billing rate for client work", value: p.hourlyBillRate ? `${money(p.hourlyBillRate, ccy)} / hour` : "—" },
                { label: "Standing deductions", value: costList(p.deductions, ccy) },
                { label: "Employer costs", value: costList(p.employerCosts, ccy) },
              ]}
            />
          </Section>
          <Section title="Payslips">
            <ListTable
              columns={[{ header: "Period" }, { header: "Run" }, { header: "Status" }, { header: "Net pay", align: "right" }]}
              rows={data.slips.map(({ slip, number, start, end, status }) => ({
                key: slip.id,
                href: ctx.href("payroll", slip.runId),
                cells: [`${dateLabel(start)} – ${dateLabel(end)}`, number ?? "Draft", <StatusBadge key="s" status={status} />, money(slip.net, slip.currency)],
              }))}
              empty={<EmptyState icon="file-text" title="No payslips yet" />}
            />
          </Section>
        </>
      ) : null}
    </Screen>
  );
}

function costList(rows: CostRow[], ccy: string): string {
  if (!rows.length) return "None";
  return rows.map((r) => `${r.label}: ${[r.fixed ? money(r.fixed, ccy) : "", r.bps ? `${r.bps / 100}%` : ""].filter(Boolean).join(" + ")}`).join(", ");
}

/* ───────────── add / edit ───────────── */

export async function personFormPage({ ctx, rest, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.peopleManage);
  const pid = rest[0];
  const now = await today(ctx);
  const { person, others, base } = await tx(ctx, async (sql) => ({
    person: pid ? await getPerson(sql, ctx, pid).catch(() => null) : null,
    others: await listPeople(sql, ctx, { status: "active", today: now }),
    base: (await getBooks(sql, ctx)).baseCurrency,
  }));
  if (pid && !person) return <NotFoundState icon="search" title="This person doesn't exist" action={<Button href={ctx.href("people")}>Back to people</Button>} />;
  const members = (await ctx.members()).filter((m) => m.principal.kind === "user" || m.principal.id === person?.principalId);
  const linked = new Set(others.map((o) => o.principalId).filter((x) => x && x !== person?.principalId));
  const preMember = sp(searchParams, "member");
  const pre = !person && preMember ? members.find((m) => m.principal.id === preMember) : undefined;
  const memberOptions = [{ value: "", label: "Not linked" }, ...members.filter((m) => !linked.has(m.principal.id)).map((m) => ({ value: m.principal.id, label: `${m.principal.name}${m.principal.email ? ` (${m.principal.email})` : ""}` }))];
  const managerOptions = [{ value: "", label: "No manager" }, ...others.filter((o) => o.id !== person?.id).map((o) => ({ value: o.id, label: o.name }))];
  const ccy = person?.payCurrency ?? base;
  const ws = ctx.workspace.slug;
  const rowsFor = (rows: CostRow[]) => [...rows, ...Array.from({ length: Math.max(1, 3 - rows.length) }, () => null)];
  const title = person ? `Edit ${person.name}` : "Add person";
  return (
    <Screen title={title} width="narrow" breadcrumbs={[{ label: "People", href: ctx.href("people") }, ...(person ? [{ label: person.name, href: ctx.href("people", person.id) }] : []), { label: person ? "Edit" : "Add" }]}>
      <OpForm ws={ws} op="person.save" fields={{ id: person?.id }} submitLabel={person ? "Save changes" : "Add person"}>
        <Section title="Basics">
          <FormGrid>
            <Field label="Full name" htmlFor="name"><Input name="name" required defaultValue={person?.name ?? pre?.principal.name ?? ""} className="h-10" /></Field>
            <Field label="Job title" htmlFor="jobTitle"><Input name="jobTitle" defaultValue={person?.jobTitle ?? ""} className="h-10" /></Field>
            <Field label="Department" htmlFor="department"><Input name="department" defaultValue={person?.department ?? ""} className="h-10" /></Field>
            <Field label="Manager" htmlFor="managerId"><Select name="managerId" options={managerOptions} defaultValue={person?.managerId ?? ""} /></Field>
            <Field label="Work email" htmlFor="email"><Input name="email" type="email" defaultValue={person?.email ?? pre?.principal.email ?? ""} className="h-10" /></Field>
            <Field label="Phone" htmlFor="phone"><Input name="phone" type="tel" defaultValue={person?.phone ?? ""} className="h-10" /></Field>
            <Field label="Type of work" htmlFor="employmentType"><Select name="employmentType" options={[...EMPLOYMENT_TYPES]} defaultValue={person?.employmentType ?? "full_time"} /></Field>
            <Field label="Signs in as" htmlFor="principalId" hint="Link a workspace member so they can see their own time off and payslips."><Select name="principalId" options={memberOptions} defaultValue={person?.principalId ?? pre?.principal.id ?? ""} /></Field>
            <Field label="Start date" htmlFor="startDate"><Input name="startDate" type="date" defaultValue={person?.startDate ?? ""} className="h-10" /></Field>
            <Field label="Last day" htmlFor="endDate" hint="Leave empty while they still work here."><Input name="endDate" type="date" defaultValue={person?.endDate ?? ""} className="h-10" /></Field>
          </FormGrid>
        </Section>
        <Section title="Pay" description="Used to prefill payslips. Payroll here records pay; it doesn't calculate tax or send money.">
          <FormGrid>
            <Field label="How they are paid" htmlFor="payType"><Select name="payType" options={[...PAY_TYPES]} defaultValue={person?.payType ?? "none"} /></Field>
            <Field label="Salary per year, or hourly rate" htmlFor="payRate"><Input name="payRate" inputMode="decimal" defaultValue={person && person.payRate ? majorString(person.payRate, ccy) : ""} placeholder="0.00" className="h-10" /></Field>
            <Field label="Pay schedule" htmlFor="payFrequency"><Select name="payFrequency" options={[...PAY_FREQUENCIES]} defaultValue={person?.payFrequency ?? "monthly"} /></Field>
            <Field label="Currency" htmlFor="payCurrency"><Input name="payCurrency" defaultValue={ccy} maxLength={3} className="h-10" /></Field>
            <Field label="Billing rate for client work (per hour)" htmlFor="hourlyBillRate"><Input name="hourlyBillRate" inputMode="decimal" defaultValue={person && person.hourlyBillRate ? majorString(person.hourlyBillRate, ccy) : ""} placeholder="0.00" className="h-10" /></Field>
          </FormGrid>
          <div className="mt-4 flex flex-col gap-4">
            {(["deductions", "employerCosts"] as const).map((prefix) => (
              <fieldset key={prefix} className="flex flex-col gap-2">
                <legend className="mb-1 text-sm font-medium">{prefix === "deductions" ? "Taken from their pay each time" : "Paid by you on top of their pay"}</legend>
                {rowsFor(person?.[prefix] ?? []).map((r, k) => (
                  <div key={k} className="grid grid-cols-[1fr_8rem] gap-2">
                    <Input name={`${prefix}_label_${k}`} defaultValue={r?.label ?? ""} placeholder={prefix === "deductions" ? "e.g. Income tax" : "e.g. Pension"} aria-label="Name" className="h-10" />
                    <Input name={`${prefix}_value_${k}`} defaultValue={r ? standingValue(r, (m) => majorString(m, ccy)) : ""} placeholder="5% or 100.00" aria-label="Amount or percent" className="h-10" />
                  </div>
                ))}
              </fieldset>
            ))}
            <Hint>Enter a percent of gross pay (like 5%) or a fixed amount.</Hint>
          </div>
        </Section>
        <Section title="Private details" description="Only people who manage HR records can see these.">
          <div className="flex flex-col gap-4">
            <Field label="Home address" htmlFor="address"><Textarea name="address" rows={2} defaultValue={person?.sensitive.address ?? ""} /></Field>
            <Field label="Bank details" htmlFor="bankDetails"><Textarea name="bankDetails" rows={2} defaultValue={person?.sensitive.bankDetails ?? ""} /></Field>
            <Field label="Emergency contact" htmlFor="emergencyContact"><Input name="emergencyContact" defaultValue={person?.sensitive.emergencyContact ?? ""} className="h-10" /></Field>
          </div>
        </Section>
      </OpForm>
    </Screen>
  );
}

/* ───────────── my payslips ───────────── */

export async function myPayslipsPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.peopleView);
  const { me, slips } = await tx(ctx, async (sql) => {
    const me = await myPerson(sql, ctx);
    const rows = me
      ? await sql`select s.*, r.number, r.period_start, r.period_end, r.pay_date from one_erp.payslips s join one_erp.payroll_runs r on r.id = s.run_id
          join one_erp.people p on p.id = s.person_id
          where s.workspace_id = ${ctx.workspace.id} and p.principal_id = ${ctx.principal.id} and r.status = 'finalized' order by r.period_end desc limit 120`
      : [];
    return { me, slips: rows.map((r) => ({ slip: toSlip(r), run: toRun({ ...r, id: r.run_id, status: "finalized" }) })) };
  });
  return (
    <Screen title="My payslips" breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "My payslips" }]} tabs={peopleTabs(ctx, "payslips", { linked: !!me })} description="Download a PDF of any payslip.">
      {!me ? (
        <EmptyState icon="user" title="Your account isn't linked to a person yet" description="Ask whoever manages people here to link your account." />
      ) : (
        <ListTable
          columns={[{ header: "Period" }, { header: "Paid on" }, { header: "Gross", hideOnMobile: true, align: "right" }, { header: "PDF" }, { header: "Net pay", align: "right" }]}
          rows={slips.map(({ slip, run }) => ({
            key: slip.id,
            cells: [
              `${dateLabel(run.periodStart)} – ${dateLabel(run.periodEnd)}`,
              dateLabel(run.payDate),
              money(slip.gross, slip.currency),
              <a key="pdf" className="text-accent hover:underline" href={apiHref(ctx, "payslip-pdf", slip.id)} target="_blank" rel="noopener">Download</a>,
              money(slip.net, slip.currency),
            ],
          }))}
          empty={<EmptyState icon="file-text" title="No payslips yet" description="They appear here once a payroll run is finalized." />}
        />
      )}
      {me ? <p className="text-xs text-muted"><Badge>Private</Badge> Only you and payroll admins can see these.</p> : null}
    </Screen>
  );
}

