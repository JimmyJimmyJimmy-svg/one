import { Avatar, Badge, Button, Card, EmptyState, NotFoundState, Icon, Input, PageHeader, Tabs, Textarea } from "@one/ui";
import Link from "next/link";
import { getThread, listInbox } from "../../server/outreach.ts";
import { P } from "../../server/perm.ts";
import type { Row } from "../../server/records.ts";
import { dateTime, label, personName, rel } from "../format.ts";
import { ApiButton, ApiForm, LiveRefresh } from "../kit.tsx";
import { sp, type PageProps } from "../types.ts";
import { loadOrNull } from "./outreach.tsx";

const FILTERS = [
  { key: "open", label: "Open" }, { key: "mine", label: "Mine" }, { key: "snoozed", label: "Snoozed" }, { key: "done", label: "Done" },
] as const;
const CH_ICON: Record<string, string> = { email: "mail", sms: "smartphone", telegram: "send" };
const who = (m: Row) => (m.contact_id ? personName(m) : m.from_addr || "Unknown sender");
const snippet = (t: string | null | undefined) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 140);

export async function InboxPage(p: PageProps) {
  const { ctx } = p;
  const want = sp(p, "state");
  const state = FILTERS.some((f) => f.key === want) ? want! : "open";
  const rows = await listInbox(ctx, state);
  return (
    <>
      <LiveRefresh ws={ctx.workspace.slug} channels={["crm:inbox"]} />
      <PageHeader title="Inbox" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Inbox" }]} description="Replies from your contacts, across email, text and Telegram." />
      <Tabs tabs={FILTERS.map((f) => ({ label: f.label, href: f.key === "open" ? ctx.href("inbox") : `${ctx.href("inbox")}?state=${f.key}`, active: f.key === state }))} />
      {rows.length === 0 ? (
        <EmptyState icon="inbox" title={state === "open" || state === "mine" ? "All caught up" : "Nothing here"}
          description={state === "open" || state === "mine" ? "New replies show up here as they arrive." : undefined} />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((m: Row) => (
            <li key={m.id}>
              <Link href={ctx.href("inbox", m.id)} className="flex min-h-14 items-start gap-3 rounded-md px-4 py-3 transition-colors hover:bg-subtle focus-visible:outline-offset-[-2px]">
                <Avatar name={who(m)} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-fg">{who(m)}</span>
                    <Icon name={CH_ICON[m.channel] ?? "message-square"} size={13} className="shrink-0 text-faint" />
                    <span className="ml-auto shrink-0 text-xs tabular-nums text-muted">{rel(m.received_at)}</span>
                  </span>
                  {m.subject ? <span className="block truncate text-sm text-fg">{m.subject}</span> : null}
                  <span className="block truncate text-sm text-muted">{snippet(m.body_text)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export async function ThreadPage(p: PageProps) {
  const { ctx } = p;
  const id = p.path[1];
  const data = await loadOrNull(id, () => getThread(ctx, id!));
  if (!data) {
    return <NotFoundState as="h3" icon="circle-help" title="Message not found" description="It may have been deleted, or you don't have access."
      action={<Button href={ctx.href("inbox")} icon="arrow-left">Back to inbox</Button>} />;
  }
  const { message: m, thread, contact } = data;
  const ws = ctx.workspace.slug;
  const name = contact ? personName(contact) : m.from_addr || "Unknown sender";
  const canReply = ctx.can(P.send) && !!m.contact_id;
  const optedOut = contact && (m.channel === "email" ? contact.email_opt_out_at : m.channel === "sms" ? contact.sms_opt_out_at : contact.telegram_opt_out_at);
  const lastSubject = [...thread].reverse().find((x: Row) => x.subject)?.subject as string | undefined;
  const replySubject = lastSubject ? (/^re:/i.test(lastSubject) ? lastSubject : `Re: ${lastSubject}`) : "";

  return (
    <>
      <LiveRefresh ws={ws} channels={["crm:inbox"]} />
      <PageHeader title={name} breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Inbox", href: ctx.href("inbox") }, { label: name }]}
        actions={<>
          <Badge tone={m.inbox_state === "open" ? "accent" : "neutral"}>{m.inbox_state === "snoozed" ? `Snoozed until ${dateTime(m.snoozed_until)}` : m.inbox_state === "done" ? "Done" : "Open"}</Badge>
          {m.inbox_state === "open" ? (
            <>
              <ApiButton ws={ws} path={`inbox/${m.id}`} body={{ state: "snoozed" }} icon="clock" success="Snoozed for a day">Snooze 1 day</ApiButton>
              <ApiButton ws={ws} path={`inbox/${m.id}`} body={{ state: "done" }} icon="check" success="Marked done">Mark done</ApiButton>
            </>
          ) : <ApiButton ws={ws} path={`inbox/${m.id}`} body={{ state: "open" }} icon="refresh-cw" success="Reopened">Reopen</ApiButton>}
        </>} />

      <div className="grid gap-4 @lg/main:grid-cols-[minmax(0,1fr)_300px]">
        <div className="flex min-w-0 flex-col gap-4">
          <ol className="flex flex-col gap-3">
            {thread.map((x: Row) => {
              const out = x.direction === "out";
              return (
                <li key={x.id} className={`flex ${out ? "justify-end" : "justify-start"}`}>
                  <div className={`min-w-0 max-w-[90%] rounded-[16px] px-4 py-3 @sm/main:max-w-[80%] ${out ? "bg-accent-soft" : "bg-surface shadow-card"} ${x.id === m.id ? "ring-2 ring-accent/40" : ""}`}>
                    <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-muted">
                      <span className="font-medium text-fg">{out ? "You" : name}</span>
                      <span>{label(x.channel)}</span>
                      <span>{dateTime(x.received_at ?? x.sent_at ?? x.created_at)}</span>
                      {out && x.status && x.status !== "sent" ? <Badge tone={x.status === "failed" || x.status === "bounced" ? "danger" : "neutral"}>{label(x.status)}</Badge> : null}
                    </div>
                    {x.subject ? <p className="mb-1 break-words text-sm font-medium text-fg">{x.subject}</p> : null}
                    <p className="whitespace-pre-wrap break-words text-sm text-fg">{x.body_text}</p>
                  </div>
                </li>
              );
            })}
          </ol>

          {canReply ? (
            optedOut ? (
              <p className="rounded-[16px] bg-subtle px-4 py-3 text-sm text-muted">{name} unsubscribed from {label(m.channel).toLowerCase()} messages, so you can't reply here.</p>
            ) : (
              <Card title={`Reply by ${label(m.channel).toLowerCase()}`}>
                <ApiForm ws={ws} path="messages" reset success="Reply sent" extra={{ channel: m.channel, contactId: m.contact_id, replyToMessageId: m.id }} className="flex flex-col gap-3">
                  {m.channel === "email" ? <Input name="subject" aria-label="Subject" defaultValue={replySubject} required maxLength={300} /> : null}
                  <Textarea name="body" aria-label="Message" rows={5} required placeholder={`Write to ${name}…`} />
                  <div className="flex justify-end"><Button type="submit" variant="primary" size="md" icon="send">Send reply</Button></div>
                </ApiForm>
              </Card>
            )
          ) : null}
        </div>

        <aside className="min-w-0">
          <Card title="Contact">
            {contact ? (
              <div className="flex flex-col gap-3 text-sm">
                <div className="flex items-center gap-3">
                  <Avatar name={name} size="md" />
                  <div className="min-w-0">
                    <Link href={ctx.href("contacts", contact.id)} className="block truncate font-medium text-fg hover:underline">{name}</Link>
                    {contact.title ? <span className="block truncate text-xs text-muted">{contact.title}</span> : null}
                  </div>
                </div>
                <dl className="flex flex-col gap-1.5">
                  {contact.company_name ? <div className="flex justify-between gap-3"><dt className="text-muted">Company</dt><dd className="truncate text-fg">{contact.company_id ? <Link className="hover:underline" href={ctx.href("companies", contact.company_id)}>{contact.company_name}</Link> : contact.company_name}</dd></div> : null}
                  {contact.email ? <div className="flex justify-between gap-3"><dt className="text-muted">Email</dt><dd className="min-w-0 break-all text-right text-fg">{contact.email}</dd></div> : null}
                  {contact.phone ? <div className="flex justify-between gap-3"><dt className="text-muted">Phone</dt><dd className="text-fg">{contact.phone}</dd></div> : null}
                  {contact.lifecycle ? <div className="flex justify-between gap-3"><dt className="text-muted">Stage</dt><dd className="text-fg">{label(contact.lifecycle)}</dd></div> : null}
                </dl>
                <Button href={ctx.href("contacts", contact.id)} variant="secondary" size="sm" icon="user">Open contact</Button>
              </div>
            ) : (
              <p className="text-sm text-muted">This sender isn't a contact yet. {m.from_addr ? <span className="break-all">({m.from_addr})</span> : null}</p>
            )}
          </Card>
        </aside>
      </div>
    </>
  );
}
