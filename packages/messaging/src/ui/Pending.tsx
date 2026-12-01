"use client";
import { Avatar, Icon, Spinner, cn, proseClass, toast } from "@one/ui";
import type { MessageView } from "../lib/views";
import { bodyHtml, timeOf } from "./format";
import { discard, editAgain, retry, type Outgoing } from "./outbox";

/**
 * A live update can bring the saved copy of a message a moment before its own send is confirmed (or a "not sent"
 * one actually landed): hide an item once the message with its key is in the list.
 */
export function unconfirmed(items: Outgoing[], messages: MessageView[]): Outgoing[] {
  if (!items.length) return items;
  const keys = new Set(messages.map((m) => m.clientKey).filter(Boolean));
  return keys.size ? items.filter((p) => !keys.has(p.key)) : items;
}

/** Messages sent from this tab that the server has not confirmed: "Sending…", or "Not sent" with Retry. */
export function PendingList({ items, me }: { items: Outgoing[]; me: string }) {
  if (!items.length) return null;
  return (
    <>
      {items.map((p) => (
        <div key={p.key} data-pending={p.status} className={cn("flex gap-3 rounded-md pb-1 pl-3 pr-12 pt-2.5 [@media(hover:hover)_and_(pointer:fine)]:pr-3", p.status === "failed" && "bg-danger-soft/60")}>
          <div className="w-9 shrink-0"><Avatar name={p.author.name} src={p.author.avatarUrl} size="md" /></div>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="truncate text-sm font-semibold text-fg">{p.author.name}</span>
              <time dateTime={p.createdAt} className="shrink-0 text-2xs text-faint">{timeOf(p.createdAt)}</time>
            </div>
            {p.body ? <div className={cn(proseClass, "break-words text-sm leading-[1.55] [&_p]:my-0", p.status === "sending" ? "text-muted" : "text-fg")} dangerouslySetInnerHTML={{ __html: bodyHtml(p.body, p.mentionNames, me) }} /> : null}
            {p.attachments.length ? <p className="text-2xs text-faint">{p.attachments.length === 1 ? p.attachments[0]!.name : `${p.attachments.length} files`}</p> : null}
            {p.status === "sending" ? (
              <p role="status" className="flex items-center gap-1.5 text-2xs text-faint"><Spinner /> Sending…</p>
            ) : (
              <div role="alert" className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs">
                <span className="flex items-center gap-1 font-medium text-danger"><Icon name="circle-alert" size={13} /> Not sent{p.error ? `: ${p.error}` : ""}</span>
                <button type="button" onClick={() => retry(p.key)} className="min-h-9 font-medium text-accent hover:underline lg:min-h-0">Retry</button>
                {p.attachments.length ? null : <button type="button" onClick={() => { if (!editAgain(p.key)) toast("Empty the message box first, then press Edit to put this message back in it."); }} className="min-h-9 text-muted hover:text-fg hover:underline lg:min-h-0">Edit</button>}
                <button type="button" onClick={() => discard(p.key)} className="min-h-9 text-muted hover:text-fg hover:underline lg:min-h-0">Delete</button>
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}
