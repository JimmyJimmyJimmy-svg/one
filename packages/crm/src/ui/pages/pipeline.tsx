/** Pipeline: board, new deal, deal record, pipeline settings. */
import { Badge, Button, Card, EmptyState, Field, Input, PageHeader, Select, Tabs, type KanbanColumn } from "@one/ui";
import { isIdle, oneToOneEmailWarning } from "../../domain/index.ts";
import { board, boardView, DEFAULT_STAGES, getDeal, listPipelines as listPipelinesRaw } from "../../server/deals.ts";
import { listSequences, listTemplates } from "../../server/outreach.ts";
import { P } from "../../server/perm.ts";
import { timeZoneOf } from "../../server/health.ts";
import * as R from "../../server/records.ts";
import { Board, StageBar, type BoardCard } from "../client/a-board.tsx";
import { PipelineEditor, type EditStage } from "../client/a-pipeline.tsx";
import { Composer, Enroll } from "../client/a-record.tsx";
import { date, label, money, personName, STATUS_TONE } from "../format.ts";
import { ApiButton, ApiForm, LiveRefresh } from "../kit.tsx";
import { sp, type PageProps } from "../types.ts";
import type { ModuleContext } from "@one/contract";

const listPipelines = async (ctx: ModuleContext) => (await listPipelinesRaw(ctx)) as unknown as { id: string; name: string; stages: Record<string, any>[] }[];
import { OfflineBanner } from "./offline.tsx";
import { canEditOf, InvoiceBadge, isId, LinkList, memberOptions, NotFound, pickable, orNotFound, OwnerLine, ReadOnlyNote, RecordLayout, Timeline } from "./people.tsx";

const DAY = 86_400_000;

// ── Board ───────────────────────────────────────────────────────────────────────────────────────

export async function BoardPage(props: PageProps) {
  const { ctx } = props;
  const want = sp(props, "pipeline");
  const { pipelines, pipeline, stages, deals, totals, currency } = await boardView(ctx, want ?? null); // one transaction
  const ws = ctx.workspace.slug;
  const now = new Date();
  const byStage = new Map(totals.stages.map((t) => [t.stageId, t]));
  // Stage dot tone (Daylight CRM-Pipeline): first open stage neutral, last open stage warning (3+ open), others accent.
  const openIds = stages.filter((s) => s.kind === "open").map((s) => s.id);
  const openTone = (id: string) => (id === openIds[0] ? "neutral" : openIds.length >= 3 && id === openIds[openIds.length - 1] ? "warning" : "accent");
  const columns: KanbanColumn[] = stages.map((s) => {
    const t = byStage.get(s.id);
    const total = money(t?.totalMinor ?? 0, currency, { compact: true });
    return {
      id: s.id, title: s.name, tone: s.kind === "won" ? "success" : s.kind === "lost" ? "neutral" : openTone(s.id),
      meta: s.kind === "open"
        ? <><span className="font-semibold text-fg">{total}</span><span>{money(t?.weightedMinor ?? 0, currency, { compact: true })} likely</span></>
        : <span className="font-semibold text-fg">{total}</span>,
    };
  });
  const stageById = new Map(stages.map((s) => [s.id, s]));
  const cards: BoardCard[] = deals.map((d) => {
    const s = stageById.get(d.stage_id);
    const last = d.last_activity_at ? new Date(d.last_activity_at) : null;
    const entered = new Date(d.stage_entered_at);
    const idle = s ? isIdle({ status: d.status, stageEnteredAt: entered }, { rotDays: s.rot_days }, last, now) : false;
    const since = last && last > entered ? last : entered;
    return {
      id: d.id, columnId: d.stage_id, title: d.title, company: d.company_name ?? (d.primary_contact_id ? personName(d) : null),
      amount: d.amount_cents == null ? null : money(d.amount_cents, d.currency, { compact: true }),
      idleDays: idle ? Math.floor((now.getTime() - since.getTime()) / DAY) : null,
      nextTask: d.next_task_at ? date(d.next_task_at) : null, status: d.status,
    };
  });
  const open = totals.stages.filter((t) => stageById.get(t.stageId)?.kind === "open");
  const openCount = open.reduce((n, t) => n + t.count, 0);
  const openTotal = open.reduce((n, t) => n + t.totalMinor, 0);
  const openWeighted = open.reduce((n, t) => n + t.weightedMinor, 0);
  const canEdit = ctx.can(P.edit) || ctx.can(P.editAll);
  return (
    <>
      <LiveRefresh ws={ws} channels={[`crm:pipeline:${pipeline.id}`]} />
      <PageHeader
        title={pipelines.length > 1 ? pipeline.name : "Pipeline"}
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Pipeline" }]}
        description={`${openCount} open ${openCount === 1 ? "deal" : "deals"} · ${money(openTotal, currency, { compact: true })} total · ${money(openWeighted, currency, { compact: true })} likely`}
        actions={<>
          {ctx.can(P.pipelines) ? <Button href={`${ctx.href("pipelines")}?pipeline=${pipeline.id}`} variant="secondary" size="md" icon="settings">Edit stages</Button> : null}
          {ctx.can(P.edit) ? <Button href={`${ctx.href("deals", "new")}?pipeline=${pipeline.id}`} variant="primary" size="md" icon="plus">New deal</Button> : null}
        </>}
      />
      <OfflineBanner ctx={ctx} />
      {pipelines.length > 1 ? <Tabs tabs={pipelines.map((p) => ({ label: p.name, href: `${ctx.href()}?pipeline=${p.id}`, active: p.id === pipeline.id }))} /> : null}
      {deals.length === 0 ? (
        <p className="text-sm text-muted">No deals yet. {ctx.can(P.edit) ? "Add your first deal to start tracking it here." : ""}</p>
      ) : null}
      <Board ws={ws} columns={columns} cards={cards} dealHref={ctx.href("deals")} canMove={canEdit}
        stages={stages.map((s) => ({ id: s.id, name: s.name, kind: s.kind }))} />
      {totals.skippedCurrency.length ? <p className="text-xs text-muted">{totals.skippedCurrency.length} deal(s) in another currency aren't counted in the totals.</p> : null}
    </>
  );
}

// ── New deal ────────────────────────────────────────────────────────────────────────────────────

export async function DealNewPage(props: PageProps) {
  const { ctx } = props;
  if (!ctx.can(P.edit)) return <EmptyState icon="lock" title="You can't add deals" description="Ask an admin for access." />;
  const [pipelines, companies, contacts] = await Promise.all([listPipelines(ctx), R.listCompanies(ctx, { limit: 2000 }), R.listContacts(ctx, { limit: 2000 })]);
  const want = sp(props, "pipeline");
  const pipeline = pipelines.find((p) => p.id === want) ?? pipelines[0]!;
  const openStages = pipeline.stages.filter((s: Record<string, any>) => s.kind === "open");
  const contactId = sp(props, "contact");
  const presetContact = contacts.find((c) => c.id === contactId);
  const companyId = sp(props, "company") ?? presetContact?.company_id ?? "";
  const qs = (pid: string) => `${ctx.href("deals", "new")}?pipeline=${pid}${contactId ? `&contact=${contactId}` : ""}${sp(props, "company") ? `&company=${sp(props, "company")}` : ""}`;
  return (
    <>
      <PageHeader title="New deal" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Pipeline", href: ctx.href() }, { label: "New deal" }]} />
      {pipelines.length > 1 ? <Tabs tabs={pipelines.map((p) => ({ label: p.name, href: qs(p.id), active: p.id === pipeline.id }))} /> : null}
      <Card className="max-w-3xl">
        <ApiForm ws={ctx.workspace.slug} path="deals" extra={{ pipelineId: pipeline.id }} then={`${ctx.href("deals")}/{id}`} success="Deal added" className="flex flex-col gap-5">
          <div className="grid gap-4 @sm/main:grid-cols-2">
            <div className="@sm/main:col-span-2"><Field label="Title" htmlFor="d-title"><Input name="title" required maxLength={200} placeholder="Website redesign for Acme" /></Field></div>
            <Field label="Amount" htmlFor="d-amount"><Input name="amount" inputMode="decimal" placeholder="0.00" /></Field>
            <Field label="Expected close" htmlFor="d-close"><Input name="expectedCloseOn" type="date" /></Field>
            <Field label="Company" htmlFor="d-company"><Select name="companyId" defaultValue={companyId} options={[{ value: "", label: "No company" }, ...companies.map((c) => ({ value: c.id, label: c.name }))]} /></Field>
            <Field label="Contact" htmlFor="d-contact"><Select name="primaryContactId" defaultValue={presetContact?.id ?? ""} options={[{ value: "", label: "No contact" }, ...contacts.map((c) => ({ value: c.id, label: personName(c) }))]} /></Field>
            <Field label="Stage" htmlFor="d-stage"><Select name="stageId" defaultValue={openStages[0]?.id} options={openStages.map((s: Record<string, any>) => ({ value: s.id, label: s.name }))} /></Field>
          </div>
          <div className="flex gap-2"><Button type="submit" variant="primary">Add deal</Button><Button href={ctx.href()} variant="ghost">Cancel</Button></div>
        </ApiForm>
      </Card>
    </>
  );
}

// ── Deal record ─────────────────────────────────────────────────────────────────────────────────

export async function DealPage(props: PageProps) {
  const { ctx } = props;
  const id = props.path[1]!;
  const data = await orNotFound(() => getDeal(ctx, id));
  if (!data) return <NotFound what="Deal" back={{ href: ctx.href(), label: "Back to pipeline" }} />;
  const { deal: d, stages, agreements } = data;
  const ws = ctx.workspace.slug;
  const canEdit = canEditOf(ctx, d.owner_id);
  const contactId: string | null = d.primary_contact_id;
  const [items, memberList, companies, contacts, templates, sequences] = await Promise.all([
    R.timeline(ctx, { dealId: id }),
    memberOptions(ctx),
    R.listCompanies(ctx, { limit: 2000 }),
    R.listContacts(ctx, { limit: 2000 }),
    ctx.can(P.agrEdit) ? listTemplates(ctx, "agreement") : Promise.resolve([]),
    ctx.can(P.seqEnroll) && contactId ? listSequences(ctx) : Promise.resolve([]),
  ]);
  const members = new Map(memberList.map((m) => [m.value, m.label]));
  const contactName = contactId ? personName({ first_name: d.first_name, last_name: d.last_name, email: d.contact_email }) : null;
  const kinds = [...(contactId && ctx.can(P.send) ? (["email"] as const) : []), "note", "call", "meeting", "task"] as ("email" | "note" | "call" | "meeting" | "task")[];
  // Same email guard as the contact page (W2 checker 5 m3): opt-out refuses, "No permission" warns.
  const blocked = contactId && d.contact_email_opt_out_at ? { email: `${contactName} unsubscribed from email.` } : contactId && !d.contact_email ? { email: "Add an email address to the contact first." } : undefined;
  const emailWarn = contactId ? oneToOneEmailWarning({ consentBasis: d.contact_consent_basis, emailOptedOut: !!d.contact_email_opt_out_at, name: contactName ?? "This contact" }) : null;
  return (
    <>
      <LiveRefresh ws={ws} channels={[`crm:pipeline:${d.pipeline_id}`, "crm:records"]} />
      <PageHeader
        title={d.title}
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: d.pipeline_name ?? "Pipeline", href: `${ctx.href()}?pipeline=${d.pipeline_id}` }, { label: d.title }]}
        description={[money(d.amount_cents, d.currency), d.company_name].filter(Boolean).join(" · ")}
        actions={ctx.can(P.del) ? (
          <ApiButton ws={ws} path={`deals/${d.id}`} method="DELETE" variant="secondary" size="md" icon="trash-2" then={`${ctx.href()}?pipeline=${d.pipeline_id}`} success="Deal deleted"
            confirm={{ title: `Delete ${d.title}?`, description: "This removes it from the pipeline.", confirmLabel: "Delete", danger: true }}>Delete</ApiButton>
        ) : undefined}
      >
        <OwnerLine ctx={ctx} ownerId={d.owner_id} members={members} path={`deals/${d.id}`} />
        <InvoiceBadge status={d.invoice_status} number={d.invoice_number} />
        {d.status !== "open" ? <>
          <Badge tone={STATUS_TONE[d.status] ?? "neutral"}>{label(d.status)}</Badge>
          <span>{d.closed_at ? `on ${date(d.closed_at)}` : ""}{d.lost_reason ? ` · ${d.lost_reason}` : ""}</span>
        </> : null}
      </PageHeader>
      <StageBar ws={ws} dealId={d.id} stageId={d.stage_id} canMove={canEdit} stages={stages.map((s) => ({ id: s.id, name: s.name, kind: s.kind }))} />
      <RecordLayout
        main={<>
          {canEdit ? <Card title="New activity"><Composer ws={ws} kinds={kinds} dealId={d.id} contactId={contactId} blocked={blocked} warn={emailWarn ? { email: emailWarn } : undefined} /></Card> : null}
          <Card title="History"><Timeline items={items} members={members} contactHref={(id) => ctx.href("contacts", id)} tz={await timeZoneOf(ctx)} /></Card>
        </>}
        side={<>
          <Card title="Details">
            <ApiForm ws={ws} path={`deals/${d.id}`} method="PATCH" success="Saved" className="flex flex-col gap-4">
              <ReadOnlyNote ctx={ctx} ownerId={d.owner_id} noun="deal" memberList={memberList} />
              <fieldset disabled={!canEdit} className="contents">
                <Field label="Title" htmlFor="dd-title"><Input name="title" required maxLength={200} defaultValue={d.title} /></Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label={`Amount (${d.currency})`} htmlFor="dd-amount"><Input name="amount" inputMode="decimal" defaultValue={d.amount_cents == null ? "" : String(Number(d.amount_cents) / 100)} /></Field>
                  <Field label="Expected close" htmlFor="dd-close"><Input name="expectedCloseOn" type="date" defaultValue={d.expected_close_on ? new Date(d.expected_close_on).toISOString().slice(0, 10) : ""} /></Field>
                </div>
                <Field label="Company" htmlFor="dd-company"><Select name="companyId" defaultValue={d.company_id ?? ""} options={[{ value: "", label: "No company" }, ...companies.map((c) => ({ value: c.id, label: c.name }))]} /></Field>
                <Field label="Contact" htmlFor="dd-contact"><Select name="primaryContactId" defaultValue={contactId ?? ""} options={[{ value: "", label: "No contact" }, ...contacts.map((c) => ({ value: c.id, label: personName(c) }))]} /></Field>
                {ctx.can(P.editAll) ? <Field label="Owner" htmlFor="dd-owner"><Select name="ownerId" defaultValue={d.owner_id ?? ""} options={[{ value: "", label: "No owner" }, ...pickable(memberList)]} /></Field> : null}
              </fieldset>
              {canEdit ? <div><Button type="submit" variant="secondary">Save details</Button></div> : null}
            </ApiForm>
          </Card>
          {contactId ? (
            <Card title="Contact">
              <div className="flex flex-col gap-3">
                <LinkList empty="" items={[{ href: ctx.href("contacts", contactId), title: contactName ?? "Contact", meta: d.contact_email ?? undefined }]} />
                {ctx.can(P.seqEnroll) && canEdit ? <Enroll ws={ws} contactId={contactId} dealId={d.id} sequences={sequences.filter((s) => s.status === "active").map((s) => ({ value: s.id, label: s.name }))} /> : null}
              </div>
            </Card>
          ) : null}
          <Card title="Agreements">
            <div className="flex flex-col gap-3">
              <LinkList empty="No agreements yet." items={agreements.map((a) => ({ href: ctx.href("agreements", a.id), title: a.title, meta: <Badge tone={STATUS_TONE[a.status] ?? "neutral"}>{label(a.status)}</Badge> }))} />
              {ctx.can(P.agrEdit) ? (
                templates.length ? (
                  <ApiForm ws={ws} path="agreements" extra={{ dealId: d.id }} then={`${ctx.href("agreements")}/{id}`} success="Agreement created" className="flex flex-wrap items-end gap-2">
                    <div className="min-w-0 flex-1 basis-40"><Select name="templateId" aria-label="Agreement template" options={templates.map((t) => ({ value: t.id, label: t.name }))} /></div>
                    <Button type="submit" variant="secondary">Create agreement</Button>
                  </ApiForm>
                ) : <p className="text-sm text-muted">Add an <a className="text-accent hover:underline" href={ctx.href("templates")}>agreement template</a> to create one here.</p>
              ) : null}
            </div>
          </Card>
        </>}
      />
    </>
  );
}

// ── Pipeline settings ───────────────────────────────────────────────────────────────────────────

export async function PipelineSettingsPage(props: PageProps) {
  const { ctx } = props;
  if (!ctx.can(P.pipelines)) return <EmptyState icon="lock" title="Only admins can change stages" description="Ask an admin if a stage should change." action={<Button href={ctx.href()} variant="secondary">Back to pipeline</Button>} />;
  const pipelines = await listPipelines(ctx);
  const want = sp(props, "pipeline");
  const p = pipelines.find((x) => x.id === want) ?? pipelines[0]!;
  const b = await board(ctx, p.id);
  const counts = new Map<string, number>();
  for (const d of b.deals) counts.set(d.stage_id, (counts.get(d.stage_id) ?? 0) + 1);
  const stages: EditStage[] = p.stages.map((s: Record<string, any>) => ({ id: s.id, key: s.id, name: s.name, probability: s.probability, kind: s.kind, rotDays: s.rot_days ?? null, deals: counts.get(s.id) ?? 0 }));
  return (
    <>
      <PageHeader title="Pipelines" description="Name your stages, set the chance to win at each one, and when a deal counts as idle."
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Pipeline", href: `${ctx.href()}?pipeline=${p.id}` }, { label: "Edit stages" }]} />
      {pipelines.length > 1 ? <Tabs tabs={pipelines.map((x) => ({ label: x.name, href: `${ctx.href("pipelines")}?pipeline=${x.id}`, active: x.id === p.id }))} /> : null}
      <div className="flex max-w-4xl flex-col gap-4">
        <Card title={p.name}>
          <PipelineEditor key={p.id} ws={ctx.workspace.slug} id={p.id} name={p.name} stages={stages} />
        </Card>
        <Card title="New pipeline" description="Starts with the usual stages. You can change them after.">
          <ApiForm ws={ctx.workspace.slug} path="pipelines" then={`${ctx.href("pipelines")}?pipeline={id}`} success="Pipeline added"
            extra={{ stages: DEFAULT_STAGES.map((s) => ({ name: s.name, probability: s.probability, kind: s.kind, rotDays: s.rotDays ?? null })) }}
            className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 basis-48"><Field label="Name" htmlFor="np-name"><Input name="name" required maxLength={100} placeholder="Partnerships" /></Field></div>
            <Button type="submit" variant="secondary">Add pipeline</Button>
          </ApiForm>
        </Card>
      </div>
    </>
  );
}
