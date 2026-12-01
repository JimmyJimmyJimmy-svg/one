import { Badge, Button, Card, Checkbox, Editor, EmptyState, NotFoundState, Field, Icon, Input, Markdown, PageHeader, Tabs, Textarea } from "@one/ui";
import Link from "next/link";
import { getAgreement, LEGAL_NOTICE, listAgreements } from "../../server/agreements.ts";
import { HttpError } from "../../server/http.ts";
import { getSequence, listSequences, listTemplates } from "../../server/outreach.ts";
import { aiState, P } from "../../server/perm.ts";
import { AiUnavailable } from "../ai-note.tsx";
import type { Row } from "../../server/records.ts";
import { SequenceEditor, type SequenceInit } from "../client/b-sequence-editor.tsx";
import { TemplateEditor } from "../client/b-template-editor.tsx";
import { date, dateTime, label, personName, rel, STATUS_TONE } from "../format.ts";
import { ApiButton, ApiForm } from "../kit.tsx";
import { sp, type PageProps } from "../types.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Load a record; null on "not found" / bad id so the page can show an empty state. */
export async function loadOrNull<T>(id: string | undefined, fn: () => Promise<T>): Promise<T | null> {
  if (!id || !UUID.test(id)) return null;
  try { return await fn(); } catch (e) { if (e instanceof HttpError && (e.status === 404 || e.status === 400)) return null; throw e; }
}

function OutreachTabs({ p, active }: { p: PageProps; active: "sequences" | "templates" | "agreements" }) {
  return (
    <Tabs tabs={[
      { label: "Sequences", href: p.ctx.href("sequences"), active: active === "sequences" },
      { label: "Templates", href: p.ctx.href("templates"), active: active === "templates" },
      { label: "Agreements", href: p.ctx.href("agreements"), active: active === "agreements" },
    ]} />
  );
}

/** Plain-text preview: markdown marks dropped, cut at a word boundary with an ellipsis. */
function snippet(body: string, max = 90): string {
  const t = body.replace(/^#{1,6}\s+|\*{1,2}|`/gm, "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  let cut = t.slice(0, max);
  const open = cut.lastIndexOf("{{");
  if (open > cut.lastIndexOf("}}") && open > 0) cut = cut.slice(0, open); // never end inside a {{field}}
  const sp = cut.lastIndexOf(" ");
  return `${(sp > cut.length * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:|"'(]+$/, "")}…`;
}

function Missing({ p, what, back }: { p: PageProps; what: string; back: string }) {
  return <NotFoundState as="h3" icon="circle-help" title={`${what} not found`} description="It may have been deleted, or you don't have access."
    action={<Button href={p.ctx.href(back)} icon="arrow-left">Back</Button>} />;
}

const tone = (s: string) => STATUS_TONE[s] ?? "neutral";
const ListRow = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <li><Link href={href} className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 rounded-md px-4 py-3 transition-colors hover:bg-subtle focus-visible:outline-offset-[-2px]">{children}</Link></li>
);

// ── Sequences ───────────────────────────────────────────────────────────────────────────────────

export async function SequencesPage(p: PageProps) {
  const { ctx } = p;
  const rows = await listSequences(ctx);
  const canManage = ctx.can(P.seqManage);
  return (
    <>
      <PageHeader title="Outreach" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Outreach" }]} description="Follow-ups that send themselves, and stop when people reply."
        actions={canManage ? <Button variant="primary" size="md" icon="plus" href={ctx.href("sequences", "new")}>New sequence</Button> : null} />
      <OutreachTabs p={p} active="sequences" />
      {rows.length === 0 ? (
        <EmptyState icon="send" title="No sequences yet" description="A sequence sends a series of messages over days, on your schedule." />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((s: Row) => (
            <ListRow key={s.id} href={ctx.href("sequences", s.id)}>
              <span className="min-w-0 flex-1 basis-48">
                <span className="block truncate text-sm font-semibold text-fg">{s.name}</span>
                <span className="text-xs text-muted">{s.steps} {s.steps === 1 ? "step" : "steps"}</span>
              </span>
              <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-muted">
                <span><span className="font-medium text-fg">{s.active}</span> active</span>
                <span><span className="font-medium text-fg">{s.enrolled}</span> added</span>
                <span><span className="font-medium text-fg">{s.replied}</span> replied</span>
                <Badge tone={tone(s.status)}>{label(s.status)}</Badge>
              </span>
            </ListRow>
          ))}
        </ul>
      )}
    </>
  );
}

const DEFAULT_SEQ: SequenceInit = { id: null, name: "", days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", tz: "contact", dailyCap: 100, stopOnReply: true, senderName: "", steps: [] };

export async function SequencePage(p: PageProps) {
  const { ctx } = p;
  const id = p.path[1]!;
  const isNew = id === "new";
  const data = isNew ? null : await loadOrNull(id, () => getSequence(ctx, id));
  if (!isNew && !data) return <Missing p={p} what="Sequence" back="sequences" />;
  const canManage = ctx.can(P.seqManage);
  if (isNew && !canManage) return <Missing p={p} what="Sequence" back="sequences" />;
  const templates = (await listTemplates(ctx)).filter((t: Row) => t.kind !== "agreement").map((t: Row) => ({ id: t.id, kind: t.kind, name: t.name }));
  const s = data?.sequence;
  const w = (s?.send_window ?? {}) as { days?: number[]; start?: string; end?: string; tz?: string };
  const init: SequenceInit = s ? {
    id: s.id, name: s.name, days: w.days ?? DEFAULT_SEQ.days, start: w.start ?? "09:00", end: w.end ?? "17:00", tz: w.tz ?? "contact",
    dailyCap: s.daily_cap ?? 100, stopOnReply: s.stop_on_reply !== false, senderName: s.sender_name ?? "",
    steps: data!.steps.map((x: Row) => ({ channel: x.channel, delayMinutes: x.delay_minutes, subject: x.subject, body: x.body, templateId: x.template_id })),
  } : DEFAULT_SEQ;
  const stats: Record<number, { sent: number; bounced: number }> = {};
  for (const r of data?.stats ?? []) if (r.step_position != null) stats[r.step_position] = { sent: r.sent, bounced: r.bounced };
  const tab = sp(p, "tab") === "people" && s ? "people" : "steps";
  const enrollments = data?.enrollments ?? [];
  const canEnroll = ctx.can(P.seqEnroll);
  const ws = ctx.workspace.slug;

  return (
    <>
      <PageHeader title={s ? s.name : "New sequence"} breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Sequences", href: ctx.href("sequences") }, { label: s ? s.name : "New" }]}
        actions={s ? (
          <>
            <span className="flex items-center"><Badge tone={tone(s.status)}>{label(s.status)}</Badge></span>
            {canManage && s.status === "active" ? <ApiButton ws={ws} path={`sequences/${s.id}/status`} body={{ status: "paused" }} icon="clock" success="Sequence paused">Pause</ApiButton> : null}
            {canManage && s.status !== "active" ? <ApiButton ws={ws} path={`sequences/${s.id}/status`} body={{ status: "active" }} icon="zap" success="Sequence is on">Turn on</ApiButton> : null}
          </>
        ) : null} />
      {s ? (
        <Tabs tabs={[
          { label: "Steps", href: ctx.href("sequences", s.id), active: tab === "steps" },
          { label: "People", href: `${ctx.href("sequences", s.id)}?tab=people`, active: tab === "people", count: enrollments.length },
        ]} />
      ) : null}
      {tab === "steps" ? (
        <SequenceEditor ws={ws} base={ctx.href()} init={init} templates={templates} stats={stats} readOnly={!canManage} />
      ) : enrollments.length === 0 ? (
        <EmptyState icon="users" title="Nobody added yet" description="Add contacts from a contact page or the contact list." />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {enrollments.map((e: Row) => (
            <li key={e.id} className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <span className="min-w-0 flex-1 basis-48">
                <Link href={ctx.href("contacts", e.contact_id)} className="block truncate text-sm font-semibold text-fg hover:underline">{personName(e)}</Link>
                <span className="text-xs text-muted">
                  {["active", "paused"].includes(e.status) ? `Step ${Number(e.current_position) + 1}${e.next_run_at ? ` · next ${rel(e.next_run_at)}` : ""}` : e.end_reason ?? `Ended ${date(e.ended_at)}`}
                </span>
              </span>
              <Badge tone={tone(e.status)}>{label(e.status)}</Badge>
              {canEnroll && ["active", "paused"].includes(e.status) ? (
                <span className="flex gap-2">
                  {e.status === "active"
                    ? <ApiButton ws={ws} path={`enrollments/${e.id}/pause`} success="Paused">Pause</ApiButton>
                    : <ApiButton ws={ws} path={`enrollments/${e.id}/resume`} success="Resumed">Resume</ApiButton>}
                  <ApiButton ws={ws} path={`enrollments/${e.id}/stop`} variant="ghost" success="Stopped"
                    confirm={{ title: "Stop this sequence for them?", description: "No more steps will be sent to this person.", confirmLabel: "Stop", danger: true }}>Stop</ApiButton>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ── Templates ───────────────────────────────────────────────────────────────────────────────────

const KIND_LABEL: Record<string, string> = { email: "Email", sms: "Text message", telegram: "Telegram", agreement: "Agreement" };
const KIND_ICON: Record<string, string> = { email: "mail", sms: "smartphone", telegram: "send", agreement: "file-text" };

function templateKinds(p: PageProps): string[] {
  return [...(p.ctx.can(P.seqManage) ? ["email", "sms", "telegram"] : []), ...(p.ctx.can(P.agrEdit) ? ["agreement"] : [])];
}

export async function TemplatesPage(p: PageProps) {
  const { ctx } = p;
  const rows = await listTemplates(ctx);
  const kinds = templateKinds(p);
  return (
    <>
      <PageHeader title="Outreach" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Outreach" }]} description="Reusable messages and agreements."
        actions={kinds.length ? <Button variant="primary" size="md" icon="plus" href={ctx.href("templates", "new")}>New template</Button> : null} />
      <OutreachTabs p={p} active="templates" />
      {rows.length === 0 ? (
        <EmptyState icon="file-text" title="No templates yet" description="Save messages you send often, then use them in sequences." />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((t: Row) => (
            <ListRow key={t.id} href={ctx.href("templates", t.id)}>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-subtle text-muted"><Icon name={KIND_ICON[t.kind] ?? "file-text"} size={16} /></span>
              <span className="min-w-0 flex-1 basis-40">
                <span className="block truncate text-sm font-semibold text-fg">{t.name}</span>
                <span className="block truncate text-xs text-muted">{t.subject || snippet(String(t.body))}</span>
              </span>
              <Badge>{KIND_LABEL[t.kind] ?? t.kind}</Badge>
            </ListRow>
          ))}
        </ul>
      )}
    </>
  );
}

export async function TemplatePage(p: PageProps) {
  const { ctx } = p;
  const id = p.path[1]!;
  const isNew = id === "new";
  const kinds = templateKinds(p);
  let t: Row | null = null;
  if (!isNew) {
    t = UUID.test(id) ? ((await listTemplates(ctx)).find((x: Row) => x.id === id) ?? null) : null;
    if (!t) return <Missing p={p} what="Template" back="templates" />;
  } else if (!kinds.length) return <Missing p={p} what="Template" back="templates" />;
  const want = sp(p, "kind");
  const init = t
    ? { id: t.id as string, kind: t.kind as string, name: t.name as string, subject: (t.subject ?? "") as string, body: t.body as string }
    : { id: null, kind: want && kinds.includes(want) ? want : kinds[0]!, name: "", subject: "", body: "" };
  const readOnly = !kinds.includes(init.kind);
  const business = await ctx.business();
  return (
    <>
      <PageHeader title={t ? t.name : "New template"} breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Templates", href: ctx.href("templates") }, { label: t ? t.name : "New" }]}
        actions={t && ctx.can(P.seqManage) ? (
          <ApiButton ws={ctx.workspace.slug} path={`templates/${t.id}`} method="DELETE" variant="ghost" icon="trash-2" then={ctx.href("templates")} success="Template deleted"
            confirm={{ title: "Delete this template?", description: "Sequences already using it keep working.", confirmLabel: "Delete", danger: true }}>Delete</ApiButton>
        ) : null} />
      <TemplateEditor ws={ctx.workspace.slug} base={ctx.href()} init={init} kinds={kinds} readOnly={readOnly}
        sender={business.defaultFromName ?? ctx.principal.name} workspace={business.name} />
    </>
  );
}

// ── Agreements ──────────────────────────────────────────────────────────────────────────────────

export async function AgreementsPage(p: PageProps) {
  const { ctx } = p;
  const rows = await listAgreements(ctx);
  return (
    <>
      <PageHeader title="Outreach" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Outreach" }]} description="Agreements sent for e-signature." />
      <OutreachTabs p={p} active="agreements" />
      {rows.length === 0 ? (
        <EmptyState icon="file-text" title="No agreements yet" description="Create an agreement from a deal, then send it for signature here." />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((a: Row) => (
            <ListRow key={a.id} href={ctx.href("agreements", a.id)}>
              <span className="min-w-0 flex-1 basis-48">
                <span className="block truncate text-sm font-semibold text-fg">{a.title}</span>
                <span className="block truncate text-xs text-muted">{[a.deal_title, a.contact_id ? personName(a) : null].filter(Boolean).join(" · ") || "No deal"}</span>
              </span>
              <span className="text-xs text-muted">{a.sent_at ? `Sent ${date(a.sent_at)}` : `Updated ${rel(a.updated_at)}`}</span>
              <Badge tone={tone(a.status)}>{label(a.status)}</Badge>
            </ListRow>
          ))}
        </ul>
      )}
    </>
  );
}

interface Issue { severity?: string; clause?: string; problem?: string; suggestion?: string }
const SEV_TONE: Record<string, "danger" | "warning" | "neutral"> = { high: "danger", medium: "warning", low: "neutral" };

export async function AgreementPage(p: PageProps) {
  const { ctx } = p;
  const id = p.path[1];
  const data = await loadOrNull(id, () => getAgreement(ctx, id!));
  if (!data) return <Missing p={p} what="Agreement" back="agreements" />;
  const { agreement: a, signers } = data;
  const ws = ctx.workspace.slug;
  const canEdit = ctx.can(P.agrEdit), canSend = ctx.can(P.agrSend);
  const signed = a.status === "accepted", isVoid = a.status === "void", draft = a.status === "draft";
  const editable = canEdit && !signed && !isVoid;
  const acked = !!a.legal_ack_at;
  const [draftAi, reviewAi] = editable ? await Promise.all([aiState(ctx, "crm.agreement_draft"), aiState(ctx, "crm.agreement_review")]) : ["plan", "plan"] as const;
  const aiDraft = draftAi === "on", aiReview = reviewAi === "on";
  const issues: Issue[] = Array.isArray(a.ai_review?.issues) ? a.ai_review.issues : [];
  const fingerprint: string | null = a.sent_content_sha256 ?? signers.find((s: Row) => s.accepted_content_sha256)?.accepted_content_sha256 ?? null;

  return (
    <>
      <PageHeader title={a.title} breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Agreements", href: ctx.href("agreements") }, { label: a.title }]}
        description={a.deal_title ? `For ${a.deal_title}` : undefined}
        actions={<>
          <Badge tone={tone(a.status)}>{label(a.status)}</Badge>
          {canSend && !signed && !isVoid ? (
            <ApiButton ws={ws} path={`agreements/${a.id}/void`} variant="ghost" success="Agreement withdrawn"
              confirm={{ title: "Withdraw this agreement?", description: "Signing links stop working. This can't be undone.", confirmLabel: "Withdraw", danger: true }}>Withdraw</ApiButton>
          ) : null}
        </>} />

      {!signed && !isVoid ? (
        <div role="note" className="mb-4 flex flex-wrap items-center gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3">
          <Icon name="triangle-alert" size={16} className="shrink-0 text-warning" />
          <p className="min-w-0 flex-1 basis-56 text-sm font-medium text-fg">{LEGAL_NOTICE}</p>
          {draft && canSend ? (acked ? (
            <span className="flex items-center gap-1.5 text-xs text-muted"><Icon name="circle-check" size={14} className="text-success" />Confirmed {dateTime(a.legal_ack_at)}</span>
          ) : (
            <ApiForm ws={ws} path={`agreements/${a.id}/acknowledge`} success="Thanks, confirmed" className="flex flex-wrap items-center gap-3">
              <Checkbox required label="I understand" className="text-sm text-fg" />
              <Button type="submit" size="sm">Confirm</Button>
            </ApiForm>
          )) : null}
        </div>
      ) : null}

      <div className="grid gap-4 @lg/main:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          {editable ? (
            <Card title="Document" description={draft ? undefined : "Saving changes makes a new version. The current signing link will stop working."}>
              <ApiForm ws={ws} path={`agreements/${a.id}`} method="PATCH" success="Agreement saved" className="flex flex-col gap-4">
                <Field label="Title" htmlFor="ag-title"><Input name="title" defaultValue={a.title} maxLength={200} required /></Field>
                <EditorField body={a.body_md} />
                <div className="flex justify-end"><Button type="submit">Save changes</Button></div>
              </ApiForm>
            </Card>
          ) : (
            <Card title="Document" description={signed ? "Signed agreements can't be changed." : undefined}>
              <Markdown source={a.body_md} />
            </Card>
          )}
          {issues.length ? (
            <Card title="Review notes" description={a.ai_review?.reviewed_at ? `Reviewed ${dateTime(a.ai_review.reviewed_at)}` : undefined}>
              <ul className="flex flex-col gap-3">
                {issues.map((x, i) => (
                  <li key={i} className="flex flex-col gap-1 border-b border-border pb-3 last:border-0 last:pb-0">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge tone={SEV_TONE[x.severity ?? ""] ?? "neutral"}>{x.severity === "high" ? "Important" : x.severity === "medium" ? "Check" : "Minor"}</Badge>
                      {x.clause ? <span className="text-xs text-muted">{x.clause}</span> : null}
                    </span>
                    {x.problem ? <p className="text-sm text-fg">{x.problem}</p> : null}
                    {x.suggestion ? <p className="text-sm text-muted">{x.suggestion}</p> : null}
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          {draft && canSend ? (
            <Card title="Send for signature">
              <ApiForm ws={ws} path={`agreements/${a.id}/send`} success="Sent for signature" className="flex flex-col gap-3">
                <fieldset disabled={!acked} className="flex flex-col gap-3">
                  <Field label="Signer name" htmlFor="ag-signer"><Input name="signerName" required maxLength={200} autoComplete="off" /></Field>
                  <Field label="Signer email" htmlFor="ag-email"><Input name="signerEmail" type="email" required maxLength={254} autoComplete="off" /></Field>
                  <Button type="submit" variant="primary" size="md" icon="send">Send for signature</Button>
                </fieldset>
                {!acked ? <p className="text-xs text-muted">Confirm the note above first.</p> : null}
              </ApiForm>
            </Card>
          ) : null}

          <Card title="Status">
            <dl className="flex flex-col gap-2 text-sm">
              <div className="flex justify-between gap-3"><dt className="text-muted">Status</dt><dd><Badge tone={tone(a.status)}>{label(a.status)}</Badge></dd></div>
              {a.sent_at ? <div className="flex justify-between gap-3"><dt className="text-muted">Sent</dt><dd className="text-fg">{dateTime(a.sent_at)}</dd></div> : null}
              {a.expires_at && !signed ? <div className="flex justify-between gap-3"><dt className="text-muted">Link expires</dt><dd className="text-fg">{date(a.expires_at)}</dd></div> : null}
              {fingerprint ? <div className="flex justify-between gap-3"><dt className="text-muted">Fingerprint</dt><dd className="font-mono text-xs text-fg" title={fingerprint}>{fingerprint.slice(0, 16)}</dd></div> : null}
            </dl>
            {signers.length ? (
              <ul className="mt-4 flex flex-col gap-3 border-t border-border pt-4">
                {signers.map((s: Row) => (
                  <li key={s.id} className="flex flex-col gap-0.5 text-sm">
                    <span className="font-medium text-fg">{s.name}</span>
                    <span className="break-all text-xs text-muted">{s.email}</span>
                    <span className="text-xs text-muted">
                      {s.accepted_at ? `Signed ${dateTime(s.accepted_at)} as "${s.typed_signature}"` : s.declined_at ? `Declined ${dateTime(s.declined_at)}${s.decline_reason ? `: ${s.decline_reason}` : ""}` : s.viewed_at ? `Opened ${dateTime(s.viewed_at)}` : "Not opened yet"}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>

          {editable && draft ? (
            <Card title="Writing help">
              <div className="flex flex-col gap-3">
                {aiDraft ? (
                  <ApiForm ws={ws} path={`agreements/${a.id}/ai-draft`} success="New draft ready" className="flex flex-col gap-2">
                    <Textarea name="instructions" rows={2} aria-label="What to change" placeholder="What should change? (optional)" />
                    <Button type="submit" icon="sparkles">Draft with assistant</Button>
                  </ApiForm>
                ) : <Button icon="sparkles" disabled>Draft with assistant</Button>}
                {aiReview ? <ApiButton ws={ws} path={`agreements/${a.id}/ai-review`} icon="eye" success="Review ready">Review</ApiButton> : <Button icon="eye" disabled>Review</Button>}
                {!aiDraft || !aiReview ? <AiUnavailable state={draftAi !== "on" ? draftAi : reviewAi} what="Writing help" ws={ws} /> : null}
              </div>
            </Card>
          ) : null}
        </aside>
      </div>
    </>
  );
}

function EditorField({ body }: { body: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-fg">Text</span>
      <Editor name="body" defaultValue={body} rows={18} />
    </div>
  );
}
