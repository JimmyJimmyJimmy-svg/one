/** People: contacts, companies, record pages, import. Also exports the shared timeline + helpers used by pipeline.tsx and work.tsx. */
import type { ModuleContext } from "@one/contract";
import { Avatar, Badge, Button, Card, EmptyState, NotFoundState, Field, Icon, Input, PageHeader, Select, Tabs, Textarea } from "@one/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { emailPermission, oneToOneEmailWarning, permissionPicker, signedUpAgainLine, signUpDate, TARGET_FIELDS } from "../../domain/index.ts";
import { HttpError } from "../../server/http.ts";
import { listSequences } from "../../server/outreach.ts";
import { aiState, P } from "../../server/perm.ts";
import * as R from "../../server/records.ts";
import * as RT from "../../server/record-types.ts";
import { timeZoneOf } from "../../server/health.ts";
import { ImportWizard } from "../client/a-import.tsx";
import { Composer, Enroll, Research } from "../client/a-record.tsx";
import { CompaniesTable, ContactsTable, type CompanyRow, type ContactRow } from "../client/a-tables.tsx";
import { dateTime, label, meetingWhen, money, personName, rel, STATUS_TONE } from "../format.ts";
import { ApiButton, ApiForm, LiveRefresh } from "../kit.tsx";
import { sp, type PageProps } from "../types.ts";

// ── shared helpers (also used by pipeline.tsx / work.tsx) ────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v: string | undefined | null): v is string => !!v && UUID_RE.test(v);

/** Run a loader; a missing (or malformed) record becomes null so the page can show an empty state. */
export async function orNotFound<T>(fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}

/** Can the current person edit a record with this owner? Mirrors server requireEditOf. */
export function canEditOf(ctx: ModuleContext, ownerId: string | null | undefined): boolean {
  if (ctx.can(P.editAll)) return true;
  return ctx.can(P.edit) && !!ownerId && ownerId === ctx.principal.id;
}

/** Unowned record a teammate may pick up (server: ownerChangeAllowed). */
export function canClaim(ctx: ModuleContext, ownerId: string | null | undefined): boolean {
  return !ownerId && ctx.can(P.edit) && !ctx.can(P.editAll);
}

export function OwnerLine({ ctx, ownerId, members, path }: { ctx: ModuleContext; ownerId: string | null | undefined; members: Map<string, string>; path: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted">
      {ownerId ? `Owner: ${members.get(ownerId) ?? "Former member"}` : "No owner yet"}
      {canClaim(ctx, ownerId) ? <ApiButton ws={ctx.workspace.slug} path={path} method="PATCH" body={{ ownerId: ctx.principal.id }} size="sm" icon="user-plus" success="Assigned to you">Assign to me</ApiButton> : null}
    </span>
  );
}

const INVOICE_TONE: Record<string, "neutral" | "accent" | "success" | "warning" | "danger"> = { draft: "neutral", issued: "accent", overdue: "warning", paid: "success", voided: "neutral" };
const INVOICE_WORD: Record<string, string> = { draft: "draft", issued: "sent", overdue: "overdue", paid: "paid", voided: "voided" };
export function InvoiceBadge({ status, number }: { status?: string | null; number?: string | null }) {
  if (!status) return null;
  return <Badge tone={INVOICE_TONE[status] ?? "neutral"}>{`Invoice ${number ? `${number} ` : ""}${INVOICE_WORD[status] ?? status}`}</Badge>;
}

/** All members incl. the built-in Automations agent (names for history). Use pickable() for owner/assignee pickers. */
export async function memberOptions(ctx: ModuleContext) {
  return (await ctx.members()).map((m) => ({ value: m.principal.id, label: m.principal.name, system: m.principal.system === true, guest: m.roleId === "guest" }));
}

import { pickable, readOnlyNote } from "../../domain/access.ts";
import { dealMoveText, joinLink } from "../../domain/flows.ts";
export { pickable };

/** Says why the details below are greyed out (checker 7, J7). Nothing when the person can edit. */
export function ReadOnlyNote({ ctx, ownerId, noun, memberList }: { ctx: ModuleContext; ownerId: string | null | undefined; noun: string; memberList: { value: string; label: string; system?: boolean; guest?: boolean }[] }) {
  const caps = { me: ctx.principal.id, view: ctx.can(P.view), viewAll: ctx.can(P.viewAll), edit: ctx.can(P.edit), editAll: ctx.can(P.editAll) };
  const o = ownerId ? memberList.find((m) => m.value === ownerId) : undefined;
  const note = readOnlyNote(caps, ownerId, noun, o?.label, !o?.guest && !o?.system);
  if (!note) return null;
  return <p className="flex items-start gap-2 text-sm text-muted" role="note"><Icon name="lock" size={14} className="mt-0.5 shrink-0" />{note}</p>;
}

export function NotFound({ what, back }: { what: string; back: { href: string; label: string } }) {
  return <NotFoundState as="h3" icon="circle-help" title={`${what} not found`} description="It may have been deleted, or you don't have access." action={<Button href={back.href}>{back.label}</Button>} />;
}

/** Two columns on large screens, stacked on mobile. */
export function RecordLayout({ main, side }: { main: ReactNode; side: ReactNode }) {
  return (
    <div className="grid gap-4 @lg/main:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-4">{main}</div>
      <div className="flex min-w-0 flex-col gap-4">{side}</div>
    </div>
  );
}

const ACT_ICON: Record<string, string> = { note: "notebook-pen", call: "phone", meeting: "calendar", task: "check-square", stage_change: "arrow-right", system: "info", email: "mail", sms: "smartphone", telegram: "send" };

/** "google" -> "Google"; a file import -> "a file". */
function sourceName(p: string): string | null {
  if (!p || p === "integrations") return null;
  if (p === "csv" || p === "spreadsheet" || p === "import" || p === "xlsx") return "a file";
  return p.split(/[-_ ]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

type Person = { email: string; id: string | null; name: string | null; you?: boolean; memberId?: string };

/**
 * "With you, Ada Lovelace, bob@x.example and 3 more"; names open the person. `self` (the page's own contact) is left out.
 * The calendar's own account reads "you" (or the teammate's name), never its email (B4 n21).
 */
function People({ people, self, href, members }: { people: Person[]; self?: string; href?: (id: string) => string; members: Map<string, string> }) {
  const list = people.filter((p) => !self || p.id !== self).sort((a, b) => Number(!!b.you) - Number(!!a.you));
  if (!list.length) return null;
  const shown = list.slice(0, 4), more = list.length - shown.length;
  return (
    <span className="min-w-0 break-words">
      With{" "}
      {shown.map((p, i) => (
        <span key={p.email}>
          {i ? ", " : ""}
          {p.you ? "you"
            : p.memberId ? <span>{members.get(p.memberId) ?? p.email}</span>
            : p.id && href ? <Link href={href(p.id)} className="text-muted underline-offset-2 hover:text-accent hover:underline">{p.name || p.email}</Link> : <span>{p.name || p.email}</span>}
        </span>
      ))}
      {more > 0 ? ` and ${more} more` : ""}
    </span>
  );
}

export function Timeline({ items, members, self, contactHref, tz }: { items: Awaited<ReturnType<typeof R.timeline>>; members: Map<string, string>; self?: string; contactHref?: (id: string) => string; tz?: string }) {
  const now = Date.now();
  if (!items.length) return <p className="py-6 text-center text-sm text-muted">Nothing here yet. Add a note or send a message to start the history.</p>;
  return (
    <ol className="flex flex-col">
      {items.map((it) => {
        if (it.kind === "move") return <MoveItem key={`move-${(it as Record<string, any>).id}`} m={it as Record<string, any>} members={members} />;
        const isMsg = it.kind === "message";
        const r = it as Record<string, any>;
        const type = isMsg ? r.channel : r.type;
        const m = (!isMsg && r.meta) || {};
        const synced = m.record === "crm.activity"; // a meeting or email brought in from a calendar, mailbox or file
        const title = isMsg
          ? `${r.direction === "in" ? "Received" : "Sent"} ${label(r.channel).toLowerCase()}${r.subject ? `: ${r.subject}` : ""}`
          : synced && r.type === "email"
            ? `${m.direction === "inbound" ? "Received email" : m.direction === "outbound" ? "Sent email" : "Email"}${r.subject ? `: ${r.subject}` : ""}`
            : synced ? `Meeting${r.subject ? `: ${r.subject}` : ""}` : r.subject || label(r.type);
        const from = m.imported ? sourceName(String(m.provider ?? "")) : null;
        const body = isMsg ? r.body_text : r.body;
        // Brought in by an import or sync: show the source, not the member who connected it (integrations n17).
        const who = !isMsg && r.created_by && !from ? members.get(r.created_by) : null;
        // A meeting from a calendar: when it is, a Join link until it ends, where, and who is in it (W5 B3 N1).
        const meeting = synced && r.type === "meeting";
        const join = meeting ? joinLink(m.video_link) ?? joinLink(m.location) : null;
        const endsAt = m.ends_at ? new Date(m.ends_at).getTime() : new Date(it.at).getTime() + 3_600_000;
        const cancelled = String(m.status ?? "").toLowerCase() === "cancelled";
        const showJoin = !!join && !cancelled && !m.all_day && endsAt > now && m.my_response !== "declined";
        const place = meeting && m.location && !(join && String(m.location).trim() === join) ? String(m.location) : null;
        return (
          <li key={`${it.kind}-${r.id}`} className="flex gap-3.5 border-b border-border py-4 first:pt-1 last:border-0 last:pb-1">
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${isMsg && r.direction === "in" ? "bg-accent-soft text-accent" : "bg-subtle text-muted"}`}>
              <Icon name={ACT_ICON[type] ?? "circle"} size={16} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <p className={`min-w-0 break-words text-sm font-semibold text-fg ${r.completed_at ? "line-through decoration-faint" : ""}`}>{title}</p>
                <time className="shrink-0 text-xs text-faint" dateTime={new Date(it.at).toISOString()} title={dateTime(it.at)}>{rel(it.at)}</time>
              </div>
              {meeting ? (
                // Text lines first, each one line-height; Join on its own row after them so a 44px touch button never
                // stretches a text line (B4 n21, 768).
                <div className="mt-1 flex flex-col gap-0.5 text-sm text-muted">
                  <span>{meetingWhen(it.at, m.ends_at, !!m.all_day, m.date, tz)}</span>
                  {place ? <span className="min-w-0 break-words">{place}</span> : null}
                  {r.people?.length ? <People people={r.people} self={self} href={contactHref} members={members} /> : null}
                  {showJoin ? <div className="mt-1.5"><Button href={join!} size="sm" variant="secondary" icon="video">Join</Button></div> : null}
                </div>
              ) : null}
              {body ? <p className="mt-1 line-clamp-6 whitespace-pre-wrap break-words text-sm text-muted">{body}</p> : null}
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-faint">
                {who ? <span>{who}</span> : null}
                {from ? <span>From {from}</span> : null}
                {synced && !meeting && m.location ? <span className="min-w-0 truncate">{String(m.location)}</span> : null}
                {synced && m.status === "tentative" ? <span>Not confirmed</span> : null}
                {meeting && cancelled ? <Badge tone="neutral">Cancelled</Badge> : null}
                {meeting && m.my_response === "declined" ? <span>You declined</span> : null}
                {r.type === "task" ? <span>{r.completed_at ? "Done" : r.due_at ? `Due ${dateTime(r.due_at)}` : "No due date"}</span> : null}
                {isMsg && r.status && !["sent", "received"].includes(r.status) ? <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{label(r.status)}</Badge> : null}
                {isMsg && r.error ? <span className="text-danger">{r.error}</span> : null}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function MoveItem({ m, members }: { m: Record<string, any>; members: Map<string, string> }) {
  const { title, tone } = dealMoveText(m, (id) => members.get(id));
  const who = m.changed_by ? members.get(m.changed_by) ?? "A former member" : null;
  const icon = tone === "owner" ? "users" : tone === "back" ? "undo-2" : tone === "won" ? "circle-check" : tone === "lost" ? "circle-x" : "arrow-right";
  return (
    <li className="flex gap-3.5 border-b border-border py-4 first:pt-1 last:border-0 last:pb-1">
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${tone === "back" || tone === "lost" ? "bg-warning-soft text-warning" : "bg-subtle text-muted"}`}>
        <Icon name={icon} size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <p className="min-w-0 break-words text-sm font-semibold text-fg">{title}</p>
          <time className="shrink-0 text-xs text-faint" dateTime={new Date(m.at).toISOString()} title={dateTime(m.at)}>{rel(m.at)}</time>
        </div>
        {who ? <p className="mt-1 text-xs text-faint">{who}</p> : null}
      </div>
    </li>
  );
}

export function LinkList({ items, empty }: { items: { href: string; title: string; meta?: ReactNode }[]; empty: string }) {
  if (!items.length) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className="flex flex-col gap-2">
      {items.map((i) => (
        <li key={i.href} className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-[16px] bg-subtle px-4 py-2.5">
          <Link href={i.href} className="min-w-0 max-w-full truncate rounded-sm text-sm font-semibold text-fg hover:text-accent max-lg:py-3">{i.title}</Link>
          {i.meta ? <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2 break-all text-xs text-muted">{i.meta}</span> : null}
        </li>
      ))}
    </ul>
  );
}

// ── Lists ────────────────────────────────────────────────────────────────────────────────────────

function PeopleHeader({ ctx, tab, q }: { ctx: ModuleContext; tab: "contacts" | "companies"; q: string }) {
  const isContacts = tab === "contacts";
  return (
    <>
      <PageHeader
        title="People"
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "People" }]}
        actions={<>
          {ctx.can(P.export) ? <ApiButton ws={ctx.workspace.slug} path={`export/${tab}`} method="GET" size="md" icon="download" download={`${tab}.csv`}>Export</ApiButton> : null}
          {ctx.can(P.import) ? <Button href={ctx.href("import")} variant="secondary" size="md" icon="upload">Import</Button> : null}
          {ctx.can(P.edit) ? <Button href={ctx.href(tab, "new")} variant="primary" size="md" icon="plus">{isContacts ? "New contact" : "New company"}</Button> : null}
        </>}
      />
      <Tabs tabs={[{ label: "Contacts", href: ctx.href("contacts"), active: isContacts }, { label: "Companies", href: ctx.href("companies"), active: !isContacts }]} />
      <form method="get" role="search" className="flex w-full gap-2 @lg/main:max-w-md">
        <Input name="q" type="search" defaultValue={q} placeholder={isContacts ? "Search name, email or company" : "Search name or website"} aria-label="Search" />
      </form>
    </>
  );
}

export async function ContactsPage(props: PageProps) {
  const { ctx } = props;
  const q = sp(props, "q") ?? "";
  const rows = await R.listContacts(ctx, { q });
  const data: ContactRow[] = rows.map((c) => ({
    id: c.id, name: personName(c), email: c.email, company: c.company_name, lifecycle: c.lifecycle, lifecycleLabel: label(c.lifecycle),
    lastActivity: c.last_activity_at ? rel(c.last_activity_at) : "—", lastActivityTs: c.last_activity_at ? new Date(c.last_activity_at).getTime() : 0,
    optedOut: !!c.email_opt_out_at,
  }));
  return (
    <>
      <PeopleHeader ctx={ctx} tab="contacts" q={q} />
      <LiveRefresh ws={ctx.workspace.slug} channels={["crm:records"]} />
      <ContactsTable rows={data} base={ctx.href("contacts")}
        empty={<EmptyState icon="users" title={q ? "No matches" : "No contacts yet"} description={q ? "Try a different search." : "Add someone you're talking to, or import a list."} />} />
    </>
  );
}

export async function CompaniesPage(props: PageProps) {
  const { ctx } = props;
  const q = sp(props, "q") ?? "";
  const rows = await R.listCompanies(ctx, { q });
  const data: CompanyRow[] = rows.map((c) => ({ id: c.id, name: c.name, domain: c.domain, industry: c.industry, contacts: c.contacts, openDeals: c.open_deals }));
  return (
    <>
      <PeopleHeader ctx={ctx} tab="companies" q={q} />
      <LiveRefresh ws={ctx.workspace.slug} channels={["crm:records"]} />
      <CompaniesTable rows={data} base={ctx.href("companies")}
        empty={<EmptyState icon="building" title={q ? "No matches" : "No companies yet"} description={q ? "Try a different search." : "Add the businesses you sell to."} />} />
    </>
  );
}

// ── Forms ───────────────────────────────────────────────────────────────────────────────────────

const LIFECYCLE_OPTIONS = R.LIFECYCLES.map((l) => ({ value: l, label: label(l) }));

async function companyOptions(ctx: ModuleContext) {
  return [{ value: "", label: "No company" }, ...(await R.listCompanies(ctx, { limit: 2000 })).map((c) => ({ value: c.id, label: c.name }))];
}

/** An opt-out overrides the recorded permission (W2 checker 2: unsubscribed contact still read "Said yes"). */
function consentHint(c?: Record<string, any>): string | undefined {
  if (!c) return undefined;
  const out = [c.email_opt_out_at && "email", c.sms_opt_out_at && "texts", c.telegram_opt_out_at && "Telegram"].filter(Boolean);
  if (c.email_opt_out_at) return `Unsubscribed from ${out.join(", ")}. Staff can't change this; it stays blocked.`;
  if (out.length) return `Unsubscribed from ${out.join(", ")}. That stays blocked whatever is chosen here.`;
  return emailPermission({ consentBasis: c.consent_basis, emailOptedOut: false }).hint ?? undefined;
}

function ContactFields({ c, companies, owners }: { c?: Record<string, any>; companies: { value: string; label: string }[]; owners?: { value: string; label: string }[] }) {
  return (
    <div className="grid gap-4 @sm/main:grid-cols-2">
      <Field label="First name" htmlFor="c-first"><Input name="firstName" defaultValue={c?.first_name ?? ""} autoComplete="off" /></Field>
      <Field label="Last name" htmlFor="c-last"><Input name="lastName" defaultValue={c?.last_name ?? ""} autoComplete="off" /></Field>
      <Field label="Email" htmlFor="c-email"><Input name="email" type="email" defaultValue={c?.email ?? ""} autoComplete="off" /></Field>
      <Field label="Phone" htmlFor="c-phone"><Input name="phone" type="tel" defaultValue={c?.phone ?? ""} autoComplete="off" /></Field>
      <Field label="Job title" htmlFor="c-title"><Input name="title" defaultValue={c?.title ?? ""} /></Field>
      <Field label="Company" htmlFor="c-company"><Select name="companyId" defaultValue={c?.company_id ?? ""} options={companies} /></Field>
      <Field label="Stage" htmlFor="c-life"><Select name="lifecycle" defaultValue={c?.lifecycle ?? "lead"} options={LIFECYCLE_OPTIONS} /></Field>
      <Field label="Time zone" htmlFor="c-tz" hint="Example: America/New_York"><Input name="timezone" defaultValue={c?.timezone ?? ""} /></Field>
      <Field label="Telegram username" htmlFor="c-tg"><Input name="telegramUsername" defaultValue={c?.telegram_username ?? ""} placeholder="@username" /></Field>
      <PermissionField c={c} />
      {owners ? <Field label="Owner" htmlFor="c-owner"><Select name="ownerId" defaultValue={c?.owner_id ?? ""} options={[{ value: "", label: "No owner" }, ...owners]} /></Field> : null}
    </div>
  );
}

function PermissionField({ c }: { c?: Record<string, any> }) {
  const pick = permissionPicker({ consentBasis: c?.consent_basis, emailOptedOut: !!c?.email_opt_out_at });
  return (
    <Field label="Permission to message" htmlFor="c-consent" hint={consentHint(c)}>
      <Select name="consentBasis" defaultValue={pick.value} options={pick.options} disabled={pick.locked} />
    </Field>
  );
}

function CompanyFields({ c, owners }: { c?: Record<string, any>; owners?: { value: string; label: string }[] }) {
  return (
    <div className="grid gap-4 @sm/main:grid-cols-2">
      <Field label="Name" htmlFor="co-name"><Input name="name" required defaultValue={c?.name ?? ""} /></Field>
      <Field label="Domain" htmlFor="co-domain" hint="Example: acme.com"><Input name="domain" defaultValue={c?.domain ?? ""} /></Field>
      <Field label="Industry" htmlFor="co-ind"><Input name="industry" defaultValue={c?.industry ?? ""} /></Field>
      <Field label="Size" htmlFor="co-size"><Input name="sizeBand" defaultValue={c?.size_band ?? ""} placeholder="11-50" /></Field>
      <Field label="Website" htmlFor="co-web"><Input name="website" defaultValue={c?.website ?? ""} /></Field>
      <Field label="Phone" htmlFor="co-phone"><Input name="phone" type="tel" defaultValue={c?.phone ?? ""} /></Field>
      <div className="@sm/main:col-span-2"><Field label="Address" htmlFor="co-addr"><Input name="address" defaultValue={c?.address ?? ""} /></Field></div>
      <div className="@sm/main:col-span-2"><Field label="About" htmlFor="co-desc"><Textarea name="description" rows={3} defaultValue={c?.description ?? ""} /></Field></div>
      {owners ? <Field label="Owner" htmlFor="co-owner"><Select name="ownerId" defaultValue={c?.owner_id ?? ""} options={[{ value: "", label: "No owner" }, ...owners]} /></Field> : null}
    </div>
  );
}

function NoAccess({ ctx }: { ctx: ModuleContext }) {
  return <EmptyState icon="lock" title="You can't add records" description="Ask an admin for access." action={<Button href={ctx.href("contacts")} variant="secondary">Back to people</Button>} />;
}

export async function ContactNewPage({ ctx }: PageProps) {
  if (!ctx.can(P.edit)) return <NoAccess ctx={ctx} />;
  const companies = await companyOptions(ctx);
  return (
    <>
      <PageHeader title="New contact" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "People", href: ctx.href("contacts") }, { label: "New contact" }]} />
      <Card className="max-w-3xl">
        <ApiForm ws={ctx.workspace.slug} path="contacts" then={`${ctx.href("contacts")}/{id}`} success="Contact added" className="flex flex-col gap-5">
          <ContactFields companies={companies} />
          <div className="flex gap-2"><Button type="submit" variant="primary">Add contact</Button><Button href={ctx.href("contacts")} variant="ghost">Cancel</Button></div>
        </ApiForm>
      </Card>
    </>
  );
}

export async function CompanyNewPage({ ctx }: PageProps) {
  if (!ctx.can(P.edit)) return <NoAccess ctx={ctx} />;
  return (
    <>
      <PageHeader title="New company" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Companies", href: ctx.href("companies") }, { label: "New company" }]} />
      <Card className="max-w-3xl">
        <ApiForm ws={ctx.workspace.slug} path="companies" then={`${ctx.href("companies")}/{id}`} success="Company added" className="flex flex-col gap-5">
          <CompanyFields />
          <div className="flex gap-2"><Button type="submit" variant="primary">Add company</Button><Button href={ctx.href("companies")} variant="ghost">Cancel</Button></div>
        </ApiForm>
      </Card>
    </>
  );
}

// ── Contact record ──────────────────────────────────────────────────────────────────────────────

const REL_KIND = [{ value: "knows", label: "Knows" }, { value: "worked_with", label: "Worked with" }, { value: "introduced", label: "Introduced us" }, { value: "family", label: "Family" }, { value: "investor", label: "Investor" }, { value: "other", label: "Other" }];
const STRENGTH = [{ value: "1", label: "Weak" }, { value: "2", label: "Good" }, { value: "3", label: "Strong" }];
const relKind = (k: string) => REL_KIND.find((x) => x.value === k)?.label ?? k;

export async function ContactPage(props: PageProps) {
  const { ctx } = props;
  const id = props.path[1]!;
  const data = await orNotFound(() => R.getContact(ctx, id));
  if (!data) return <NotFound what="Contact" back={{ href: ctx.href("contacts"), label: "Back to people" }} />;
  const { contact: c, deals, enrollments, relationships, agreements } = data;
  const ws = ctx.workspace.slug;
  const canEdit = canEditOf(ctx, c.owner_id);
  const [items, memberList, companies, aiOn, sequences, others] = await Promise.all([
    R.timeline(ctx, { contactId: id }),
    memberOptions(ctx),
    companyOptions(ctx),
    aiState(ctx, "crm.research"),
    ctx.can(P.seqEnroll) ? listSequences(ctx) : Promise.resolve([]),
    ctx.can(P.del) && ctx.can(P.editAll) ? R.listContacts(ctx, { limit: 2000 }) : Promise.resolve([]),
  ]);
  const members = new Map(memberList.map((m) => [m.value, m.label]));
  const name = personName(c);
  const optOuts = [c.email_opt_out_at && "email", c.sms_opt_out_at && "texts", c.telegram_opt_out_at && "Telegram"].filter(Boolean) as string[];
  const perm = emailPermission({ consentBasis: c.consent_basis, emailOptedOut: !!c.email_opt_out_at });
  const otherOptOuts = optOuts.filter((o) => o !== "email");
  const canSend = ctx.can(P.send);
  const blocked: { email?: string; sms?: string; telegram?: string } = {};
  if (c.email_opt_out_at) blocked.email = "This person unsubscribed from email.";
  else if (!c.email) blocked.email = "Add an email address first.";
  if (c.sms_opt_out_at) blocked.sms = "This person opted out of texts.";
  else if (!c.phone) blocked.sms = "Add a phone number first.";
  if (c.telegram_opt_out_at) blocked.telegram = "This person opted out of Telegram.";
  // Same words + date format as Marketing (consent adjudication 2026-11-28).
  const resignup = signedUpAgainLine({ consentBasis: c.consent_basis, emailOptedOut: !!c.email_opt_out_at, resignupAt: c.consent_resignup_at },
    c.consent_resignup_at ? signUpDate(c.consent_resignup_at) : "");
  const emailWarn = c.email ? oneToOneEmailWarning({ consentBasis: c.consent_basis, emailOptedOut: !!c.email_opt_out_at, name }) : null;
  const kinds = [...(canSend ? (["email", "sms", "telegram"] as const) : []), ...(canEdit ? (["note", "call", "meeting", "task"] as const) : [])] as ("email" | "sms" | "telegram" | "note" | "call" | "meeting" | "task")[];
  const activeSeqs = sequences.filter((s) => s.status === "active").map((s) => ({ value: s.id, label: s.name }));

  return (
    <>
      <LiveRefresh ws={ws} channels={["crm:records"]} />
      <PageHeader
        title={name}
        description={[c.title, c.company_name].filter(Boolean).join(" at ") || undefined}
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "People", href: ctx.href("contacts") }, { label: name }]}
        actions={<>
          {ctx.can(P.edit) ? <Button href={`${ctx.href("deals", "new")}?contact=${c.id}`} variant="secondary" size="md" icon="plus">New deal</Button> : null}
          {ctx.can(P.del) ? <ApiButton ws={ws} path={`contacts/${c.id}`} method="DELETE" variant="secondary" size="md" icon="trash-2" then={ctx.href("contacts")} success="Contact deleted"
            confirm={{ title: `Delete ${name}?`, description: "Their history stays in reports. Active sequences stop.", confirmLabel: "Delete", danger: true }}>Delete</ApiButton> : null}
        </>}
        leading={<Avatar name={name} size="md" />}
      >
        <Badge tone="accent">{label(c.lifecycle)}</Badge>
        {/* Email permission: same words as Marketing > Audience (shared label set, W2 checker 3 M2). */}
        <Badge tone={perm.tone}>Email: {perm.label}</Badge>
        {otherOptOuts.length ? <Badge tone="warning">Unsubscribed from {otherOptOuts.join(", ")}</Badge> : null}
        <OwnerLine ctx={ctx} ownerId={c.owner_id} members={members} path={`contacts/${c.id}`} />
      </PageHeader>
      {resignup ? (
        <div role="note" data-testid="signed-up-again" className="flex flex-wrap items-center gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3">
          <Icon name="triangle-alert" size={16} className="shrink-0 text-warning" />
          <p className="min-w-0 flex-1 basis-56 text-sm text-fg"><span className="font-medium">{resignup}.</span> They stay at "No permission" until someone restores it.</p>
          {canEdit ? <ApiButton ws={ws} path={`contacts/${c.id}/restore-permission`} size="sm" icon="circle-check" success="Permission restored"
            confirm={{ title: `Restore email permission for ${name}?`, description: "They signed up again themselves. They will get marketing email again. Your name and the time are recorded.", confirmLabel: "Restore permission" }}>Restore permission</ApiButton> : null}
        </div>
      ) : null}
      <RecordLayout
        main={<>
          {kinds.length ? <Card title="New activity">
            <Composer ws={ws} kinds={kinds} contactId={c.id} blocked={blocked} warn={emailWarn ? { email: emailWarn } : undefined} />
          </Card> : null}
          <Card title="History"><Timeline items={items} members={members} self={c.id} contactHref={(id) => ctx.href("contacts", id)} tz={await timeZoneOf(ctx)} /></Card>
          <Card title="Details">
            <ApiForm ws={ws} path={`contacts/${c.id}`} method="PATCH" success="Saved" className="flex flex-col gap-5">
              <ReadOnlyNote ctx={ctx} ownerId={c.owner_id} noun="contact" memberList={memberList} />
              <fieldset disabled={!canEdit} className="contents">
                <ContactFields c={c} companies={companies} owners={ctx.can(P.editAll) ? pickable(memberList) : undefined} />
              </fieldset>
              {canEdit ? <div><Button type="submit" variant="secondary">Save details</Button></div> : null}
            </ApiForm>
          </Card>
        </>}
        side={<>
          <Card title="Research">
            <Research ws={ws} targetKind="contact" targetId={c.id} ai={aiOn} canEdit={canEdit} allowed={["title", "phone", "timezone"]} />
          </Card>
          <Card title="Deals">
            <LinkList empty="No deals yet." items={deals.map((d) => ({ href: ctx.href("deals", d.id), title: d.title, meta: <>{money(d.amount_cents, d.currency, { compact: true })}<Badge tone={STATUS_TONE[d.status] ?? "neutral"}>{d.status === "open" ? d.stage_name : label(d.status)}</Badge><InvoiceBadge status={d.invoice_status} number={d.invoice_number} /></> }))} />
          </Card>
          <Card title="Sequences">
            <div className="flex flex-col gap-3">
              <LinkList empty="Not in any sequence." items={enrollments.map((e) => ({ href: ctx.href("sequences", e.sequence_id), title: e.sequence_name, meta: <>{e.status === "active" && e.next_run_at ? <span>Next {rel(e.next_run_at)}</span> : null}<Badge tone={STATUS_TONE[e.status] ?? "neutral"}>{label(e.status)}</Badge></> }))} />
              {ctx.can(P.seqEnroll) && canEdit ? <Enroll ws={ws} contactId={c.id} sequences={activeSeqs} /> : null}
            </div>
          </Card>
          <Card title="Who knows them">
            <div className="flex flex-col gap-3">
              {relationships.length ? (
                <ul className="flex flex-col gap-2">
                  {relationships.map((r) => (
                    <li key={r.id} className="text-sm">
                      <span className="font-medium text-fg">{r.from_kind === "member" ? members.get(r.from_id) ?? "Former member" : personName(r)}</span>
                      <span className="text-muted"> · {relKind(r.kind)} · {STRENGTH.find((s) => s.value === String(r.strength))?.label ?? ""}</span>
                      {r.note ? <p className="text-xs text-muted">{r.note}</p> : null}
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-muted">No one on your team is linked yet.</p>}
              {ctx.can(P.edit) ? (
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-sm font-semibold text-accent max-lg:min-h-11 [&::-webkit-details-marker]:hidden">
                    <Icon name="chevron-right" size={16} className="shrink-0 transition-transform group-open:rotate-90" />Add a connection
                  </summary>
                  <ApiForm ws={ws} path="relationships" extra={{ toContactId: c.id, fromKind: "member" }} success="Connection saved" reset className="mt-3 flex flex-col gap-3">
                    <Field label="Who" htmlFor="rel-who"><Select name="fromId" defaultValue={ctx.principal.id} options={pickable(memberList)} /></Field>
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="How" htmlFor="rel-kind"><Select name="kind" options={REL_KIND} /></Field>
                      <Field label="Strength" htmlFor="rel-str"><Select name="strength" defaultValue="2" options={STRENGTH} /></Field>
                    </div>
                    <Field label="Note" htmlFor="rel-note"><Input name="note" maxLength={500} /></Field>
                    <div><Button type="submit" variant="secondary" size="sm">Save connection</Button></div>
                  </ApiForm>
                </details>
              ) : null}
            </div>
          </Card>
          {agreements.length ? (
            <Card title="Agreements">
              <LinkList empty="" items={agreements.map((a) => ({ href: ctx.href("agreements", a.id), title: a.title, meta: <Badge tone={STATUS_TONE[a.status] ?? "neutral"}>{label(a.status)}</Badge> }))} />
            </Card>
          ) : null}
          {others.length > 1 ? (
            <Card title="Merge a duplicate" description="Fold another contact into this one. Its history moves here.">
              <ApiForm ws={ws} path="contacts/merge" extra={{ survivorId: c.id }} success="Contacts merged" confirm="Merge the selected contact into this one? This can't be undone." className="flex flex-col gap-3">
                <Select name="loserId" className="[&>select]:text-ellipsis" aria-label="Duplicate contact" options={others.filter((o) => o.id !== c.id).map((o) => ({ value: o.id, label: `${personName(o)}${o.email ? ` (${o.email})` : ""}` }))} />
                <div><Button type="submit" variant="secondary">Merge</Button></div>
              </ApiForm>
            </Card>
          ) : null}
        </>}
      />
    </>
  );
}

// ── Company record ──────────────────────────────────────────────────────────────────────────────

export async function CompanyPage(props: PageProps) {
  const { ctx } = props;
  const id = props.path[1]!;
  const data = await orNotFound(() => R.getCompany(ctx, id));
  if (!data) return <NotFound what="Company" back={{ href: ctx.href("companies"), label: "Back to companies" }} />;
  const { company: co, contacts, deals, research } = data;
  const ws = ctx.workspace.slug;
  const canEdit = canEditOf(ctx, co.owner_id);
  const [items, memberList, aiOn] = await Promise.all([R.timeline(ctx, { companyId: id }), memberOptions(ctx), aiState(ctx, "crm.research")]);
  const members = new Map(memberList.map((m) => [m.value, m.label]));
  return (
    <>
      <LiveRefresh ws={ws} channels={["crm:records"]} />
      <PageHeader
        title={co.name}
        description={[co.industry, co.domain].filter(Boolean).join(" · ") || undefined}
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Companies", href: ctx.href("companies") }, { label: co.name }]}
        actions={<>
          {ctx.can(P.edit) ? <Button href={`${ctx.href("deals", "new")}?company=${co.id}`} variant="secondary" size="md" icon="plus">New deal</Button> : null}
          {ctx.can(P.del) ? <ApiButton ws={ws} path={`companies/${co.id}`} method="DELETE" variant="secondary" size="md" icon="trash-2" then={ctx.href("companies")} success="Company deleted"
            confirm={{ title: `Delete ${co.name}?`, description: "Its contacts stay, without a company.", confirmLabel: "Delete", danger: true }}>Delete</ApiButton> : null}
        </>}
        leading={<Avatar name={co.name} size="md" />}
      >
        <OwnerLine ctx={ctx} ownerId={co.owner_id} members={members} path={`companies/${co.id}`} />
      </PageHeader>
      <RecordLayout
        main={<>
          {canEdit ? <Card title="New activity"><Composer ws={ws} kinds={["note", "call", "meeting", "task"]} companyId={co.id} /></Card> : null}
          <Card title="History"><Timeline items={items} members={members} contactHref={(id) => ctx.href("contacts", id)} tz={await timeZoneOf(ctx)} /></Card>
          <Card title="Details">
            <ApiForm ws={ws} path={`companies/${co.id}`} method="PATCH" success="Saved" className="flex flex-col gap-5">
              <ReadOnlyNote ctx={ctx} ownerId={co.owner_id} noun="company" memberList={memberList} />
              <fieldset disabled={!canEdit} className="contents">
                <CompanyFields c={co} owners={ctx.can(P.editAll) ? pickable(memberList) : undefined} />
              </fieldset>
              {canEdit ? <div><Button type="submit" variant="secondary">Save details</Button></div> : null}
            </ApiForm>
          </Card>
        </>}
        side={<>
          <Card title="Research">
            <Research ws={ws} targetKind="company" targetId={co.id} ai={aiOn} canEdit={canEdit}
              allowed={["industry", "size_band", "website", "phone", "address", "description", "domain"]}
              initial={research ? { id: research.id, status: research.status, result: research.result, sources: research.sources, error: research.error, accepted_at: research.accepted_at ? String(research.accepted_at) : null } : null} />
          </Card>
          <Card title="People" actions={ctx.can(P.edit) ? <Button href={ctx.href("contacts", "new")} variant="ghost" size="sm" icon="plus" aria-label="New contact" /> : undefined}>
            <LinkList empty="No people at this company yet." items={contacts.map((p) => ({ href: ctx.href("contacts", p.id), title: personName(p), meta: p.title ? <span className="max-w-[140px] truncate">{p.title}</span> : undefined }))} />
          </Card>
          <Card title="Deals">
            <LinkList empty="No deals yet." items={deals.map((d) => ({ href: ctx.href("deals", d.id), title: d.title, meta: <>{money(d.amount_cents, d.currency, { compact: true })}<Badge tone={STATUS_TONE[d.status] ?? "neutral"}>{d.status === "open" ? d.stage_name : label(d.status)}</Badge><InvoiceBadge status={d.invoice_status} number={d.invoice_number} /></> }))} />
          </Card>
        </>}
      />
    </>
  );
}

// ── Import ──────────────────────────────────────────────────────────────────────────────────────

export async function ImportPage({ ctx }: PageProps) {
  const archived = ctx.can(P.edit) ? (await RT.listArchived(ctx)).items : [];
  if (!ctx.can(P.import) && !archived.length) return <EmptyState icon="lock" title="You can't import" description="Ask an admin for access." />;
  return (
    <>
      <PageHeader title="Import" description="Bring in contacts or companies from a spreadsheet. People with the same email (or companies with the same website) are updated, not duplicated."
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "People", href: ctx.href("contacts") }, { label: "Import" }]} />
      <div className="max-w-4xl space-y-6">
        {ctx.can(P.import) ? <ImportWizard ws={ctx.workspace.slug} fields={{ contact: TARGET_FIELDS.contact, company: TARGET_FIELDS.company }} contactsHref={ctx.href("contacts")} companiesHref={ctx.href("companies")} /> : null}
        {archived.length ? <ArchivedImports ws={ctx.workspace.slug} items={archived} /> : null}
      </div>
    </>
  );
}

const ARCHIVED_TYPE = { contact: "Contact", company: "Company", deal: "Deal" } as const;

/** Owner ruling M3: records a member removed by undoing their import (or that a sync reported deleted) can come back. */
function ArchivedImports({ ws, items }: { ws: string; items: RT.ArchivedItem[] }) {
  return (
    <Card title="Archived from imports">
      <p className="mb-3 text-sm text-muted">These were taken out of Sales when an import was undone, or when the connected app said they were deleted. Bring one back to put it in Sales again. Sequences a contact was in stay stopped.</p>
      <ul className="divide-y divide-border" data-testid="archived-imports">
        {items.map((it) => (
          <li key={it.id} className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 py-3">
            <div className="min-w-0 flex-1 basis-56">
              <p className="truncate text-sm font-medium text-fg">{it.name}</p>
              <p className="truncate text-xs text-muted">{ARCHIVED_TYPE[it.type]}{it.detail ? ` · ${it.detail}` : ""} · {it.reason === "sync_deleted" ? "deleted in the connected app" : "import undone"} {rel(it.archivedAt)}</p>
            </div>
            <ApiButton ws={ws} path={`imports/archived/${it.id}/restore`} size="sm" icon="refresh-cw" success="Brought back to Sales"
              confirm={{ title: `Bring back ${it.name}?`, description: "It goes back into Sales with its details and history. Sequences it was in stay stopped, and unsubscribes are kept. Your name and the time are recorded.", confirmLabel: "Bring back" }}>Bring back</ApiButton>
          </li>
        ))}
      </ul>
    </Card>
  );
}

