/**
 * Email screens (server components), page key "email":
 *   email | email/broadcasts            Broadcasts tab          email/broadcasts/<id>   one broadcast
 *   email/sequences                     Sequences tab           email/sequences/<id>    sequence editor
 *   email/templates                     Templates tab           email/templates/<id>    email editor + live preview
 *   email/audience                      Audience: contacts      email/audience/import   paste CSV
 *   email/audience/contacts/<id>        one contact
 *   email/audience/segments             Audience: segments      email/audience/segments/<id>
 *   email/offline                       items that arrived while the app was off (?all=1 shows reviewed too)
 * Data comes from ./server/* (the same functions the api calls), so the UI never sees more than an agent can.
 */
import type { ModuleContext } from "@one/contract";
import type { ReactNode } from "react";
import { Badge, Button, EmptyState, Icon, NotFoundState, PageHeader, cn, controlClass } from "@one/ui";
import { AI, PERM } from "../shared/types.ts";
import { aiState } from "../shared/ai.tsx";
import { HttpError, isUuid } from "../shared/http.ts";
import { consentLabel, crmMarkHint, describeDelay, signedUpAfterNoNote, signedUpWhileOutNote, suppressReasonLabel } from "./lib/util.ts";
import * as audience from "./server/audience.ts";
import * as content from "./server/content.ts";
import * as offline from "./server/offline.ts";
import { offlineCountOnce } from "./server/offline.ts";
import { agentOptions } from "./server/agent.ts";
import { AgentActionPanel, AgentMessageList } from "./ui/agent.tsx";
import { MarkReviewedButton, StartSkippedButton } from "./ui/offline.tsx";
import { LiveRefresh } from "./ui/shared.tsx";
import { AddContactButton, ContactActions, ImportForm, NewSegmentButton, RemoveMemberButton, SegmentEditor } from "./ui/audience.tsx";
import { BroadcastEditor, NewBroadcastButton, NewSequenceButton, NewTemplateButton, SequenceEditor, TemplateEditor, type SequenceData } from "./ui/content.tsx";

type Params = Record<string, string | string[] | undefined>;
type Tab = "broadcasts" | "sequences" | "templates" | "audience";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const notFound = (what: string) => <NotFoundState icon="search" title={`${what} not found`} description="It may have been deleted." />;
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
const fmtDateTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" }) : "");
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "0%");

async function load<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

export async function emailPage(ctx: ModuleContext, params: string[], sp: Params) {
  const [section = "broadcasts", id, third, ...rest] = params;
  if (rest.length) return notFound("Page");
  // Tab lists show the "arrived while off" notice: start its read now, in parallel with the tab's own data.
  if (!id || (section === "audience" && id === "segments" && !third)) void offlineCountOnce(ctx);
  switch (section) {
    case "broadcasts":
      if (third) return notFound("Page");
      return id ? (isUuid(id) ? <BroadcastScreen ctx={ctx} id={id} /> : notFound("Broadcast")) : <BroadcastsTab ctx={ctx} />;
    case "sequences":
      if (third) return notFound("Page");
      return id ? (isUuid(id) ? <SequenceScreen ctx={ctx} id={id} /> : notFound("Sequence")) : <SequencesTab ctx={ctx} />;
    case "templates":
      if (third) return notFound("Page");
      return id ? (isUuid(id) ? <TemplateScreen ctx={ctx} id={id} /> : notFound("Email")) : <TemplatesTab ctx={ctx} />;
    case "audience":
      if (!id) return <ContactsTab ctx={ctx} q={one(sp.q)} />;
      if (id === "import" && !third) return <ImportScreen ctx={ctx} />;
      if (id === "contacts" && third && isUuid(third)) return <ContactScreen ctx={ctx} id={third} />;
      if (id === "segments" && !third) return <SegmentsTab ctx={ctx} />;
      if (id === "segments" && third && isUuid(third)) return <SegmentScreen ctx={ctx} id={third} />;
      return notFound("Page");
    case "offline":
      if (id) return notFound("Page");
      return <OfflineScreen ctx={ctx} all={one(sp.all) === "1"} />;
    default:
      return notFound("Page");
  }
}

/* ───────── frame ───────── */

const TABS: Array<{ t: Tab; label: string }> = [
  { t: "broadcasts", label: "Broadcasts" }, { t: "sequences", label: "Sequences" }, { t: "templates", label: "Templates" }, { t: "audience", label: "Audience" },
];

/**
 * Section tabs. Same look as the kit Tabs, but the four labels share the width on a phone (no cut-off last tab,
 * nothing hidden behind a sideways scroll) and sit left-aligned from sm up.
 */
function EmailTabs({ ctx, tab }: { ctx: ModuleContext; tab: Tab }) {
  return (
    <nav className="mb-3.5 w-full @lg/main:mb-6 rounded-full bg-surface p-1 shadow-card @sm/main:w-max" aria-label="Sections">
      <ul className="grid grid-cols-4 gap-0.5 @sm/main:flex @sm/main:gap-1">
        {TABS.map(({ t, label }) => (
          <li key={t} className="min-w-0">
            <a href={ctx.href("email", t)} aria-current={t === tab ? "page" : undefined}
              className={`flex h-9 items-center justify-center whitespace-nowrap rounded-full px-1 text-[13px] font-semibold transition-colors duration-150 ease-one max-lg:h-11 motion-reduce:transition-none @sm/main:px-3.5 @sm/main:text-sm ${t === tab ? "bg-ink text-ink-fg" : "text-muted hover:bg-subtle hover:text-fg"}`}>
              {label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Tab frame. The business-address notice is not here: it shows only where sending happens (broadcast, sequence). */
function Frame({ ctx, tab, actions, children }: { ctx: ModuleContext; tab: Tab; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <PageHeader title="Email" description="Send newsletters, set up automatic emails and look after your audience." actions={actions} />
      <EmailTabs ctx={ctx} tab={tab} />
      <OfflineNotice ctx={ctx} />
      {children}
    </div>
  );
}

/** "N items arrived while this app was off", until someone reviews them. */
export async function OfflineNotice({ ctx, count }: { ctx: ModuleContext; count?: number }) {
  // count: already read with the page's other data (saves a transaction after render; W3 speed).
  const n = count ?? (await offline.offlineCountOnce(ctx));
  if (!n) return null;
  return (
    <div className="mb-5 flex flex-col gap-2 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg @sm/main:flex-row @sm/main:items-center @sm/main:justify-between" role="status" data-testid="offline-notice">
      <span className="flex items-start gap-3"><Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-warning" /><span>{n === 1 ? "1 item arrived" : `${n} items arrived`} while this app was off. New contacts and opt-outs are already saved; automatic emails were not sent.</span></span>
      <a href={ctx.href("email", "offline")} className="inline-flex items-center font-semibold text-accent hover:underline max-lg:min-h-11">Review</a>
    </div>
  );
}

async function OfflineScreen({ ctx, all }: { ctx: ModuleContext; all: boolean }) {
  const data = await offline.listOffline(ctx, { all });
  const canStart = ctx.can(PERM.email);
  const back = <a href={ctx.href("email")} className="inline-flex items-center text-sm text-accent hover:underline max-lg:min-h-11">Back to email</a>;
  return (
    <div className="min-w-0">
      <PageHeader title="While this app was off" description="What came in while Marketing was turned off. Contacts, consent and opt-outs were saved. Emails that would have started automatically were not sent; start them here for anyone who should still get them." actions={back} />
      {data.items.length === 0
        ? <EmptyState icon="check-square" title={all ? "Nothing arrived while this app was off" : "All reviewed"} description={all ? "Items show here after the app is turned back on." : "Nothing new to look at."} />
        : (
          <div className="flex flex-col gap-4">
            <List testId="offline-list">
              {data.items.map((it) => (
                <li key={it.id} className="flex min-h-14 flex-col gap-2 px-4 py-3 @md/main:flex-row @md/main:items-center @md/main:justify-between @md/main:gap-4">
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm text-fg [overflow-wrap:anywhere]">{it.summary}</span>
                    <span className="text-xs text-muted">
                      {fmtDateTime(it.arrivedAt)}
                      {it.skippedSequences.length ? ` · Not started: ${it.skippedSequences.map((s) => s.name).join(", ")}` : ""}
                      {it.startedAt ? ` · Started ${fmtDateTime(it.startedAt)}` : ""}
                    </span>
                  </span>
                  {canStart && it.contactId && it.skippedSequences.length && !it.startedAt
                    ? <StartSkippedButton slug={ctx.workspace.slug} id={it.id} label="Start for this person" />
                    : it.contactId && it.contactEmail
                      ? <a href={ctx.href("email", "audience", "contacts", it.contactId)} className="inline-flex items-center text-sm text-accent hover:underline max-lg:min-h-11">View contact</a>
                      : null}
                </li>
              ))}
            </List>
            {!all && data.open ? <MarkReviewedButton slug={ctx.workspace.slug} count={data.open} /> : null}
          </div>
        )}
      <p className="mt-4 text-sm text-muted">
        <a href={all ? ctx.href("email", "offline") : `${ctx.href("email", "offline")}?all=1`} className="inline-flex items-center text-accent hover:underline max-lg:min-h-11">{all ? "Show only new items" : "Show reviewed items too"}</a>
      </p>
    </div>
  );
}

/** Full-width rows, like the other lists in the app (contacts, recipients). */
function List({ children, testId }: { children: ReactNode; testId?: string }) {
  return <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card" data-testid={testId}>{children}</ul>;
}

function Card({ href, title, badge, lines }: { href: string; title: string; badge?: ReactNode; lines: ReactNode[] }) {
  const shown = lines.filter(Boolean);
  return (
    <li>
      <a href={href} className="flex min-h-14 flex-col gap-1 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px] @md/main:flex-row @md/main:items-center @md/main:gap-4">
        <span className="flex min-w-0 items-center justify-between gap-2 @md/main:w-2/5 @md/main:flex-none @md/main:justify-start">
          <span className="truncate font-semibold text-fg">{title}</span>
          {badge}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 @lg/main:flex-row @lg/main:items-center @lg/main:justify-between @lg/main:gap-4">
          {shown.map((l, i) => <span key={i} className={`min-w-0 text-sm text-muted [overflow-wrap:anywhere] ${i === shown.length - 1 && shown.length > 1 ? "@lg/main:shrink-0 @lg/main:text-right" : ""}`}>{l}</span>)}
        </span>
      </a>
    </li>
  );
}

/**
 * Status pill in the page-header actions slot. The kit stretches every action to full width on phones
 * (max-sm:[&>*]:flex-1); the wrapper takes that stretch so the pill itself keeps its own width.
 */
const pill = (badge: ReactNode) => <span className="flex">{badge}</span>;

const SEND_BADGE: Record<string, ReactNode> = {
  draft: <Badge>Draft</Badge>, scheduled: <Badge tone="accent">Scheduled</Badge>, sending: <Badge tone="accent">Sending</Badge>,
  sent: <Badge tone="success">Sent</Badge>, cancelled: <Badge tone="warning">Stopped</Badge>,
};

function Stat({ label, value, sub, subTone }: { label: string; value: string | number; sub?: string; subTone?: "accent" | "danger" }) {
  return (
    <div className="min-w-0 rounded-lg bg-surface p-5 shadow-card">
      <p className="text-[13px] text-muted">{label}</p>
      <p className="mt-1.5 font-display text-[22px] leading-[26px] tracking-[-0.03em] tabular-nums text-fg @lg/main:text-[28px] @lg/main:leading-[30px]">{value}</p>
      {sub ? <p className={`mt-1 text-[13px] ${subTone === "accent" ? "font-semibold text-accent" : subTone === "danger" ? "font-semibold text-danger" : "text-faint"}`}>{sub}</p> : null}
    </div>
  );
}

/* ───────── broadcasts ───────── */

async function BroadcastsTab({ ctx }: { ctx: ModuleContext }) {
  const [list, options] = await Promise.all([content.listBroadcasts(ctx), content.emailOptions(ctx)]);
  const slug = ctx.workspace.slug;
  const canEdit = ctx.can(PERM.email);
  const newBtn = canEdit ? (options.templates.length
    ? <NewBroadcastButton slug={slug} baseHref={ctx.href("email", "broadcasts")} templates={options.templates} segments={options.segments} />
    : <NewTemplateButton slug={slug} baseHref={ctx.href("email", "templates")} label="Write your first email" />) : null;
  return (
    <Frame ctx={ctx} tab="broadcasts" actions={list.length ? newBtn : null}>
      {list.length === 0 ? (
        <EmptyState icon="send" title="No broadcasts yet" description={options.templates.length ? "A broadcast sends one email to a group of people, now or at a time you pick." : "Write an email first, then send it to your audience as a broadcast."} action={newBtn ?? undefined} />
      ) : (
        <List>
          {list.map((b) => {
            const c = b.counts ?? {};
            const when = b.status === "scheduled" ? `Goes out ${fmtDateTime(b.scheduledAt)}` : b.finishedAt ? `Sent ${fmtDate(b.finishedAt)}` : `Created ${fmtDate(b.createdAt)}`;
            return (
              <Card key={b.id} href={ctx.href("email", "broadcasts", b.id)} title={b.name} badge={SEND_BADGE[b.status]}
                lines={[b.templateName ? `“${b.templateName}” to ${b.segmentName ?? "nobody yet"}` : "No email chosen yet",
                  b.status === "sent" || b.status === "sending" || b.status === "cancelled" ? `${c.sent ?? 0} sent, ${pct(c.opened ?? 0, c.sent ?? 0)} opened, ${pct(c.clicked ?? 0, c.sent ?? 0)} clicked` : null, when]} />
            );
          })}
        </List>
      )}
    </Frame>
  );
}

async function BroadcastScreen({ ctx, id }: { ctx: ModuleContext; id: string }) {
  const d = await load(() => content.getBroadcast(ctx, id));
  if (!d) return notFound("Broadcast");
  const [options, settings] = await Promise.all([content.emailOptions(ctx), content.getEmailSettings(ctx)]);
  const addressMissing = !settings.postalAddress;
  const b = d.broadcast;
  const c = b.counts ?? {};
  const listHref = ctx.href("email", "broadcasts");
  const showResults = b.status !== "draft" && b.status !== "scheduled";
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={b.name} breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Broadcasts", href: listHref }, { label: b.name }]}
        actions={pill(SEND_BADGE[b.status])} />
      {/* W2 checker 3 J5: the send runs as a job; follow it live (start, progress, finish, hold) instead of a reload. */}
      {b.status === "scheduled" || b.status === "sending" ? <LiveRefresh ws={ctx.workspace.slug} channels={[`marketing:send:${b.id}`]} safetyMs={15_000} /> : null}
      {b.status === "scheduled" ? <p className="text-sm text-fg">Scheduled for <strong>{fmtDateTime(b.scheduledAt)}</strong>.</p> : null}
      {!showResults && !ctx.can(PERM.email) && d.problems.length ? <p className="text-sm text-muted">Not ready to send: {d.problems[0]}</p> : null}
      {d.estimate && d.estimate.willSend > 0 ? (
        <p className="text-sm text-muted" data-testid="estimate">
          {d.estimate.willSend} {d.estimate.willSend === 1 ? "person" : "people"} will get it{d.estimate.skipped ? `; ${d.estimate.skipped} skipped (${Object.entries(d.estimate.reasons).map(([r, n]) => `${n} ${suppressReasonLabel(r).toLowerCase()}`).join(", ")})` : ""}.
        </p>
      ) : null}
      {d.template ? <p className="text-sm text-muted">Email: <a className="text-accent underline-offset-2 hover:underline" href={ctx.href("email", "templates", d.template.id)}>{d.template.name}</a> · subject “{b.subjectOverride || d.template.subject || "no subject yet"}”</p> : null}
      {ctx.can(PERM.email) ? (
        <BroadcastEditor slug={ctx.workspace.slug} broadcast={b} templates={options.templates} segments={options.segments} campaigns={options.campaigns}
          canSend={ctx.can(PERM.send)} listHref={listHref} estimate={d.estimate} addressMissing={addressMissing}
          /* The address has its own notice with an inline fix; the first other problem is shown in the editor's notice. */
          problems={addressMissing ? d.problems.filter((p) => !p.startsWith("Add your business address")) : d.problems}
          audienceHref={ctx.href("email", "audience")} templateHref={d.template ? ctx.href("email", "templates", d.template.id) : null} />
      ) : null}
      {showResults ? (
        <>
          <div className="grid grid-cols-2 gap-3 @lg/main:grid-cols-4 @lg/main:gap-4">
            <Stat label="Sent" value={c.sent ?? 0} sub={b.status === "sending" ? "still sending" : undefined} subTone="accent" />
            <Stat label="Opened" value={c.opened ?? 0} sub={pct(c.opened ?? 0, c.sent ?? 0)} />
            <Stat label="Clicked" value={c.clicked ?? 0} sub={pct(c.clicked ?? 0, c.sent ?? 0)} />
            <Stat label="Skipped" value={c.suppressed ?? 0} sub={c.failed ? `${c.failed} failed` : undefined} subTone="danger" />
          </div>
          <section>
            <h2 className="mb-3 px-1 font-display text-xl font-medium text-fg">Recipients</h2>
            <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card" data-testid="recipients">
              {d.messages.map((m) => (
                <li key={m.id} className="flex min-h-14 flex-col justify-center gap-0.5 px-4 py-3 text-sm @md/main:flex-row @md/main:items-center @md/main:justify-between">
                  <span className="truncate text-fg">{m.to ?? "(deleted contact)"}</span>
                  <span className="text-muted">
                    {m.status === "suppressed" ? `Skipped: ${suppressReasonLabel(m.reason)}` : m.status === "failed" ? `Failed: ${m.reason ?? ""}` : m.clickedAt ? "Clicked" : m.openedAt ? "Opened" : m.status === "queued" ? "Waiting" : "Sent"}
                  </span>
                </li>
              ))}
              {d.messages.length === 0 ? <li className="px-4 py-3 text-sm text-muted">Nobody yet.</li> : null}
            </ul>
          </section>
        </>
      ) : null}
    </div>
  );
}

/* ───────── sequences ───────── */

function triggerText(t: { type: string; formId?: string; segmentId?: string; stage?: string }, forms: Map<string, string>, segs: Map<string, string>) {
  switch (t.type) {
    case "form": return `Starts when someone fills in ${forms.has(t.formId ?? "") ? `“${forms.get(t.formId ?? "")}”` : "a form"}`;
    case "segment_join": return `Starts when someone is added to “${segs.get(t.segmentId ?? "") ?? "a list"}”`;
    case "crm_stage": return `Starts when a deal reaches “${t.stage || "a stage"}”`;
    default: return "You add people yourself";
  }
}

function peopleText(emails: number, now: number, total: number): string {
  const e = `${emails} ${emails === 1 ? "email" : "emails"}`;
  if (!total) return `${e}, nobody has started yet`;
  return `${e}, ${now} ${now === 1 ? "person" : "people"} getting it now (${total} in total)`;
}

async function SequencesTab({ ctx }: { ctx: ModuleContext }) {
  const [list, options] = await Promise.all([content.listSequences(ctx), content.emailOptions(ctx)]);
  const forms = new Map(options.forms.map((f) => [f.id, f.name]));
  const segs = new Map(options.segments.map((s) => [s.id, s.name]));
  const btn = ctx.can(PERM.email) ? <NewSequenceButton slug={ctx.workspace.slug} baseHref={ctx.href("email", "sequences")} /> : null;
  return (
    <Frame ctx={ctx} tab="sequences" actions={list.length ? btn : null}>
      {list.length === 0 ? (
        <EmptyState icon="workflow" title="No sequences yet" description="A sequence sends a few emails automatically, spaced out over days, e.g. after someone fills in your contact form." action={btn ?? undefined} />
      ) : (
        <List>
          {list.map((s) => (
            <Card key={s.id} href={ctx.href("email", "sequences", s.id)} title={s.name}
              badge={s.status === "active" ? <Badge tone="success">On</Badge> : <Badge>{s.status === "draft" ? "Draft" : "Off"}</Badge>}
              lines={[triggerText(s.trigger as SequenceData["trigger"], forms, segs), peopleText(s.steps.length, s.enrolled.active, s.enrolled.total)]} />
          ))}
        </List>
      )}
    </Frame>
  );
}

async function SequenceScreen({ ctx, id }: { ctx: ModuleContext; id: string }) {
  // W3 speed: every read starts at once (one wait, not three in a row).
  const [d, options, settings, agents, aiOff] = await Promise.all([
    load(() => content.getSequence(ctx, id)), content.emailOptions(ctx), content.getEmailSettings(ctx), agentOptions(ctx), aiState(ctx, AI.emailDraft),
  ]);
  if (!d) return notFound("Sequence");
  const s = d.sequence;
  const listHref = ctx.href("email", "sequences");
  const tplName = new Map(options.templates.map((t) => [t.id, t.name]));
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={s.name} breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Sequences", href: listHref }, { label: s.name }]}
        actions={pill(s.status === "active" ? <Badge tone="success">On</Badge> : <Badge>{s.status === "draft" ? "Draft" : "Off"}</Badge>)} />
      {ctx.can(PERM.email) ? (
        <SequenceEditor slug={ctx.workspace.slug} sequence={s as SequenceData} templates={options.templates} forms={options.forms}
          listSegments={options.segments.filter((x) => x.kind === "static")} canSend={ctx.can(PERM.send)} listHref={listHref} problems={d.problems} addressMissing={!settings.postalAddress} />
      ) : (
        <ol className="list-decimal pl-6 text-sm">{s.steps.map((p) => <li key={p.id}>{tplName.get(p.templateId) ?? "Email"}, {describeDelay(p.delayMinutes)}</li>)}</ol>
      )}
      {s.steps.length ? (
        <section>
          <h2 className="mb-3 px-1 font-display text-xl font-medium text-fg">Results by email</h2>
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
            {s.steps.map((p, i) => {
              const st = d.stepStats[p.id] ?? { sent: 0, opened: 0, clicked: 0 };
              return (
                <li key={p.id} className="flex min-h-14 flex-col justify-center gap-0.5 px-4 py-3 text-sm @md/main:flex-row @md/main:items-center @md/main:justify-between">
                  <span className="text-fg">{i + 1}. {tplName.get(p.templateId) ?? "Email"} <span className="text-muted">({describeDelay(p.delayMinutes)})</span></span>
                  <span className="text-muted" data-testid={`step-stats-${i}`}>{st.sent} sent · {pct(st.opened, st.sent)} opened · {pct(st.clicked, st.sent)} clicked</span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="agent-h" className="flex flex-col gap-4 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
        <div>
          <h2 id="agent-h" className="font-display text-xl font-medium text-fg">Message an agent</h2>
          <p className="text-sm text-muted">When someone starts this sequence, an agent from your AI team gets a message about them.</p>
        </div>
        <AgentActionPanel slug={ctx.workspace.slug} sequenceId={s.id} agents={agents} action={d.agentAction} aiOff={aiOff} canEdit={ctx.can(PERM.email)} />
        {d.agentAction || d.agentMessages.length ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-base font-semibold text-fg">Messages sent</h3>
            <AgentMessageList items={d.agentMessages} contactHref={ctx.href("email", "audience", "contacts")} />
            {d.agentMessages.some((m) => Date.now() - Date.parse(m.createdAt ?? "") < 10 * 60_000 && (m.status === "pending" || (m.status === "sent" && (!m.replyStatus || m.replyStatus === "waiting_confirmation"))))
              ? <LiveRefresh ws={ctx.workspace.slug} channels={[`marketing:sequence:${s.id}`]} safetyMs={15_000} /> : null}
          </div>
        ) : null}
      </section>
      <section>
        <h2 className="mb-3 px-1 font-display text-xl font-medium text-fg">People</h2>
        {d.enrollments.length === 0 ? <p className="text-sm text-muted">Nobody yet.</p> : (
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card" data-testid="enrollments">
            {d.enrollments.map((e) => (
              <li key={e.id} className="flex min-h-14 flex-col justify-center gap-0.5 px-4 py-3 text-sm @md/main:flex-row @md/main:items-center @md/main:justify-between">
                <a className="truncate text-fg hover:underline" href={ctx.href("email", "audience", "contacts", e.contactId)}>{e.email ?? "(deleted contact)"}</a>
                <span className="text-muted">
                  {e.stepsSent} of {s.steps.length} sent · {e.status === "active" ? (e.nextRunAt ? `next ${fmtDateTime(e.nextRunAt)}` : "in progress") : e.status === "completed" ? "finished" : `stopped${e.exitReason ? ` (${e.exitReason === "contact_archived" ? "removed from an import in CRM" : e.exitReason.replace("_", " ")})` : ""}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/* ───────── templates ───────── */

async function TemplatesTab({ ctx }: { ctx: ModuleContext }) {
  const list = await content.listTemplates(ctx);
  const btn = ctx.can(PERM.email) ? <NewTemplateButton slug={ctx.workspace.slug} baseHref={ctx.href("email", "templates")} /> : null;
  return (
    <Frame ctx={ctx} tab="templates" actions={list.length ? btn : null}>
      {list.length === 0 ? (
        <EmptyState icon="mail" title="No emails yet" description="Write an email once, then send it as a broadcast or use it in a sequence." action={btn ?? undefined} />
      ) : (
        <List>
          {list.map((t) => <Card key={t.id} href={ctx.href("email", "templates", t.id)} title={t.name} lines={[t.subject || "No subject yet", `Edited ${fmtDate(t.updatedAt)}`]} />)}
        </List>
      )}
    </Frame>
  );
}

async function TemplateScreen({ ctx, id }: { ctx: ModuleContext; id: string }) {
  const d = await load(() => content.getTemplate(ctx, id));
  if (!d) return notFound("Email");
  const listHref = ctx.href("email", "templates");
  const [aiOff, settings] = await Promise.all([aiState(ctx, AI.emailDraft), content.getEmailSettings(ctx)]);
  const aiEnabled = aiOff === false;
  const t = d.template;
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={t.name} breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Templates", href: listHref }, { label: t.name }]}
        description={d.usedBy.broadcasts || d.usedBy.sequenceSteps ? `Used by ${d.usedBy.broadcasts} broadcasts and ${d.usedBy.sequenceSteps} sequence emails.` : undefined} />
      {ctx.can(PERM.email) ? (
        <TemplateEditor slug={ctx.workspace.slug} template={t} aiEnabled={aiEnabled} aiOff={aiOff} listHref={listHref} defaultFromName={settings.fromName}
          footer={{ businessName: settings.businessName, postalAddress: settings.postalAddress, unsubscribeUrl: ctx.publicHref("u", "preview") }} />
      ) : <p className="text-sm text-muted">You can look at this email but not change it.</p>}
    </div>
  );
}

/* ───────── audience ───────── */

function AudienceNav({ ctx, current }: { ctx: ModuleContext; current: "contacts" | "segments" }) {
  const cls = (on: boolean) => `inline-flex h-9 items-center rounded-full px-3.5 text-sm font-semibold max-lg:h-11 ${on ? "bg-ink text-ink-fg" : "text-muted hover:bg-subtle hover:text-fg"}`;
  return (
    <nav className="mb-4 flex w-max max-w-full gap-1 rounded-full bg-surface p-1 shadow-card" aria-label="Audience">
      <a href={ctx.href("email", "audience")} className={cls(current === "contacts")} aria-current={current === "contacts" ? "page" : undefined}>Contacts</a>
      <a href={ctx.href("email", "audience", "segments")} className={cls(current === "segments")} aria-current={current === "segments" ? "page" : undefined}>Segments</a>
    </nav>
  );
}

async function ContactsTab({ ctx, q }: { ctx: ModuleContext; q: string }) {
  const { contacts, total } = await audience.listContacts(ctx, { q, limit: 200 });
  const slug = ctx.workspace.slug;
  const canEdit = ctx.can(PERM.audience);
  // One name for each action everywhere ("Import contacts", "Add contact"); when the list is empty they sit in the empty state only.
  const actions = canEdit ? (
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" icon="upload" href={ctx.href("email", "audience", "import")}>Import contacts</Button>
      <AddContactButton slug={slug} />
    </div>
  ) : null;
  return (
    <Frame ctx={ctx} tab="audience" actions={total === 0 ? null : actions}>
      <AudienceNav ctx={ctx} current="contacts" />
      {total === 0 ? (
        <EmptyState icon="users" title="No contacts yet" description="People join when they fill in a form on your website. You can also add them yourself or paste a list."
          action={actions ?? undefined} />
      ) : (
        <>
          <form method="get" className="mb-3 flex gap-2" role="search">
            <input name="q" defaultValue={q} placeholder="Search by name or email" aria-label="Search contacts" className={cn(controlClass, "h-10 min-w-0 flex-1 rounded-full max-lg:h-11")} />
            <Button variant="secondary" type="submit">Search</Button>
          </form>
          <p className="mb-2 px-1 text-xs text-muted">{q ? `${contacts.length} found` : `${total} ${total === 1 ? "contact" : "contacts"}`}{!q && total > contacts.length ? `, newest ${contacts.length} shown` : ""}</p>
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card" data-testid="contacts">
            {contacts.map((c) => {
              const cl = consentLabel(c.consent, c.crmMark);
              return (
                <li key={c.id}>
                  <a href={ctx.href("email", "audience", "contacts", c.id)} className="flex min-h-14 items-center justify-between gap-3 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px]">
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-sm font-semibold text-fg">{c.name || c.email}</span>
                      {c.name ? <span className="truncate text-xs text-muted">{c.email}</span> : null}
                      {c.tags.length ? <span className="truncate text-xs text-muted">{c.tags.length === 1 ? "Tag" : "Tags"}: {c.tags.join(", ")}</span> : null}
                      {signedUpAfterNoNote(c.consent, c.signedUpAfterNoAt) ? <span className="text-xs text-warning" data-testid="signed-up-after-no">{signedUpAfterNoNote(c.consent, c.signedUpAfterNoAt)}</span> : null}
                    </span>
                    <Badge tone={cl.tone}>{cl.label}</Badge>
                  </a>
                </li>
              );
            })}
            {contacts.length === 0 ? <li className="px-4 py-3 text-sm text-muted">Nobody matches “{q}”.</li> : null}
          </ul>
        </>
      )}
    </Frame>
  );
}

function ImportScreen({ ctx }: { ctx: ModuleContext }) {
  const back = ctx.href("email", "audience");
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title="Import contacts" breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Audience", href: back }, { label: "Import" }]} />
      {ctx.can(PERM.audience) ? <ImportForm slug={ctx.workspace.slug} backHref={back} /> : <p className="text-sm text-muted">Ask an admin to import contacts.</p>}
    </div>
  );
}

async function ContactScreen({ ctx, id }: { ctx: ModuleContext; id: string }) {
  const d = await load(() => audience.getContact(ctx, id));
  if (!d) return notFound("Contact");
  const c = d.contact;
  const cl = consentLabel(c.consent, c.crmMark);
  const back = ctx.href("email", "audience");
  const afterNo = signedUpAfterNoNote(c.consent, c.signedUpAfterNoAt);
  const whileOut = signedUpWhileOutNote(c.consent, c.signedUpWhileOutAt);
  // Restore is a CRM write (one write path, consent adjudication 2026-11-28): link to the CRM contact where it lives.
  const crmCard = afterNo && c.crmContactId && ctx.modules.isActive("crm")
    ? await ctx.modules.resolveEntity({ module: "crm", entity: "contact", id: c.crmContactId }).catch(() => null)
    : null;
  const restoreHref = crmCard && crmCard.found ? crmCard.card.url : null;
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={c.name || c.email} breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Audience", href: back }, { label: c.name || c.email }]}
        actions={pill(<Badge tone={cl.tone}>{cl.label}</Badge>)} />
      {crmMarkHint(c.consent, c.crmMark) ? <p className="text-sm text-muted" data-testid="crm-permission">{crmMarkHint(c.consent, c.crmMark)}</p> : null}
      {afterNo ? (
        <div className="flex flex-col gap-2 rounded-[16px] bg-subtle py-3 pl-4 pr-3 text-sm @md/main:flex-row @md/main:items-center @md/main:justify-between" data-testid="signed-up-after-no">
          <p className="text-fg"><span className="font-medium">{afterNo}.</span> <span className="text-muted">Not emailed until permission is restored in CRM.</span></p>
          {restoreHref
            ? <Button variant="secondary" size="sm" href={restoreHref} className="shrink-0">Restore permission</Button>
            : <p className="text-muted">Someone with access to this person in CRM can restore permission there.</p>}
        </div>
      ) : null}
      {whileOut ? (
        <p className="rounded-[16px] bg-subtle py-3 pl-4 pr-3 text-sm text-fg" data-testid="signed-up-while-out">{whileOut}.</p>
      ) : null}
      <dl className="grid gap-x-6 gap-y-4 rounded-lg bg-surface p-5 text-sm shadow-card @md/main:grid-cols-3 @lg/main:p-6">
        <div><dt className="text-muted">Email</dt><dd className="break-all text-fg">{c.email}</dd></div>
        <div><dt className="text-muted">Added</dt><dd className="text-fg">{fmtDate(c.createdAt)}</dd></div>
        <div><dt className="text-muted">Last opened or clicked</dt><dd className="text-fg">{c.lastEngagedAt ? fmtDate(c.lastEngagedAt) : "Never"}</dd></div>
        {c.consentAt ? <div><dt className="text-muted">Permission changed</dt><dd className="text-fg">{fmtDate(c.consentAt)}</dd></div> : null}
        {d.segments.length ? <div><dt className="text-muted">Lists</dt><dd className="text-fg">{d.segments.map((s) => s.name).join(", ")}</dd></div> : null}
      </dl>
      {ctx.can(PERM.audience) ? (
        <ContactActions slug={ctx.workspace.slug} id={c.id} name={c.name ?? ""} tags={c.tags} canUnsubscribe={c.consent === "subscribed" || c.consent === "pending"} listHref={back} />
      ) : null}
      <section>
        <h2 className="mb-3 px-1 font-display text-xl font-medium text-fg">Emails</h2>
        {d.messages.length === 0 ? <p className="text-sm text-muted">No emails yet.</p> : (
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
            {d.messages.map((m) => (
              <li key={m.id} className="flex min-h-14 flex-col justify-center gap-0.5 px-4 py-3 text-sm @md/main:flex-row @md/main:items-center @md/main:justify-between">
                <span className="truncate text-fg">{m.subject}</span>
                <span className="text-muted">{m.status === "suppressed" ? "Skipped" : m.clickedAt ? "Clicked" : m.openedAt ? "Opened" : m.sentAt ? `Sent ${fmtDate(m.sentAt)}` : m.status}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

async function SegmentsTab({ ctx }: { ctx: ModuleContext }) {
  const { segments } = await audience.listSegments(ctx);
  const base = ctx.href("email", "audience", "segments");
  return (
    <Frame ctx={ctx} tab="audience" actions={ctx.can(PERM.audience) ? <NewSegmentButton slug={ctx.workspace.slug} baseHref={base} /> : null}>
      <AudienceNav ctx={ctx} current="segments" />
      <List testId="segments">
        {segments.map((s) => (
          <Card key={s.id} href={`${base}/${s.id}`} title={s.name} badge={s.systemKey ? <Badge>Built in</Badge> : null}
            lines={[s.kind === "rule" ? "Updates on its own" : "A list you add people to", `${s.count} ${s.count === 1 ? "person" : "people"}`]} />
        ))}
      </List>
    </Frame>
  );
}

async function SegmentScreen({ ctx, id }: { ctx: ModuleContext; id: string }) {
  const d = await load(() => audience.getSegment(ctx, id));
  if (!d) return notFound("Segment");
  const s = d.segment;
  const base = ctx.href("email", "audience", "segments");
  const canEdit = ctx.can(PERM.audience);
  return (
    <div className="flex min-w-0 flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={s.name} description={`${s.count} ${s.count === 1 ? "person" : "people"} · ${s.kind === "rule" ? "updates on its own" : "a list you add people to"}`}
        breadcrumbs={[{ label: "Email", href: ctx.href("email") }, { label: "Segments", href: base }, { label: s.name }]} />
      {canEdit ? <SegmentEditor slug={ctx.workspace.slug} id={s.id} name={s.name} kind={s.kind} rule={s.rule} system={!!s.systemKey} listHref={base} /> : null}
      <section>
        <h2 className="mb-3 px-1 font-display text-xl font-medium text-fg">People</h2>
        {d.members.length === 0 ? <p className="text-sm text-muted">Nobody yet.</p> : (
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
            {d.members.map((m) => {
              const cl = consentLabel(m.consent, m.crmMark);
              return (
                <li key={m.id} className="flex min-h-14 items-center justify-between gap-2 px-4 py-1.5">
                  <a href={ctx.href("email", "audience", "contacts", m.id)} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-sm">
                    <span className="truncate text-fg">{m.name || m.email}</span>
                    <Badge tone={cl.tone}>{cl.label}</Badge>
                  </a>
                  {canEdit && s.kind === "static" ? <RemoveMemberButton slug={ctx.workspace.slug} segmentId={s.id} contactId={m.id} /> : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
