"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { SidePaneProps } from "@one/contract";
import { Button, EmptyState, Icon } from "@one/ui";
import { InlineText } from "@/lib/InlineText";

type Item = { id: string; title: string; body: string | null; link: string | null; read: boolean; at: string; app?: string | null };

/** Meta line (Daylight W6, U14 K10): "Nov 29, 2:28 PM · CRM"; the year only when it is not this year. */
function meta(n: Item): string {
  const d = new Date(n.at);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const when = d.toLocaleString("en", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), hour: "numeric", minute: "2-digit" });
  return n.app ? `${when} · ${n.app}` : when;
}

// Last list per workspace+person, so a reopened panel paints at once while it refreshes.
const memo = new Map<string, Item[]>();

/**
 * Notifications as a panel over the current page. Opening an item marks it read, goes to its
 * page and closes the panel; "Mark all read" stays in the panel. The full page stays at /w/<ws>/notifications.
 */
export function NotificationsPane({ ws, me, close, fullHref, onUnread }: SidePaneProps & { onUnread?: (n: number) => void }) {
  const key = `${ws}:${me}`;
  const [items, setItems] = useState<Item[] | null>(() => memo.get(key) ?? null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/core/notifications/${ws}`, { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as { items: Item[] };
      memo.set(key, j.items);
      setItems(j.items);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [ws, key]);

  useEffect(() => { void load(); }, [load]);

  const markRead = async (id?: string) => {
    setItems((cur) => {
      const next = (cur ?? []).map((i) => (id === undefined || i.id === id ? { ...i, read: true } : i));
      memo.set(key, next);
      return next;
    });
    try {
      const r = await fetch(`/api/core/notifications/${ws}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(id ? { id } : {}), keepalive: true });
      if (r.ok) onUnread?.(((await r.json()) as { unread: number }).unread);
    } catch { /* the full page and the next open re-read the truth */ }
  };

  const unread = (items ?? []).filter((i) => !i.read).length;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="notifications-pane">
      <div className="flex h-14 shrink-0 items-center gap-2 px-4 lg:h-12">
        <h2 className="min-w-0 flex-1 truncate font-display text-xl text-fg">Notifications</h2>
        {unread > 0 ? <Button variant="ghost" size="sm" onClick={() => void markRead()}>Mark all read</Button> : null}
        <button type="button" onClick={close} aria-label="Close notifications" className="flex h-11 w-11 items-center justify-center rounded-full bg-subtle text-muted hover:bg-border/60 hover:text-fg lg:h-9 lg:w-9">
          <Icon name="x" size={18} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {items === null ? (
          failed ? (
            <div className="p-6 text-sm text-muted">Couldn&apos;t load notifications. <button type="button" className="font-medium text-accent underline" onClick={() => void load()}>Try again</button></div>
          ) : (
            <ul aria-busy="true" aria-label="Loading notifications" className="flex flex-col gap-0.5">
              {[0, 1, 2, 3].map((i) => (
                <li key={i} className="mx-1 flex gap-3 px-3.5 py-3"><span className="mt-1 h-3 w-3/4 animate-pulse rounded bg-subtle" /></li>
              ))}
            </ul>
          )
        ) : items.length === 0 ? (
          <div className="p-4"><EmptyState icon="bell" title="You're all caught up" description="Mentions, assignments and alerts from your apps show up here." /></div>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {items.map((n) => {
              const inner = (
                <>
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read ? "bg-transparent" : "bg-accent"}`} aria-label={n.read ? undefined : "Unread"} />
                  <span className="min-w-0 flex-1">
                    <span className={`block text-sm ${n.read ? "text-fg" : "font-semibold text-fg"}`}><InlineText text={n.title} /></span>
                    {n.body ? <span className="mt-0.5 block text-sm text-muted"><InlineText text={n.body} /></span> : null}
                    <span className="mt-0.5 block text-2xs text-faint">{meta(n)}</span>
                  </span>
                </>
              );
              return (
                <li key={n.id}>
                  {n.link ? (
                    <Link href={n.link} onClick={() => { void markRead(n.id); close(); }} className="mx-1 flex gap-3 rounded-[14px] px-3.5 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px]">{inner}</Link>
                  ) : (
                    <button type="button" onClick={() => void markRead(n.id)} className="mx-1 flex w-[calc(100%-8px)] gap-3 rounded-[14px] px-3.5 py-3 text-left hover:bg-subtle focus-visible:outline-offset-[-2px]">{inner}</button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {/* U14 K10: divider + full-width ghost button, so the list visibly scrolls above the footer. */}
      <div className="mt-1 shrink-0 border-t border-border px-2 pt-2">
        <Link href={fullHref} onClick={close} className="flex h-11 w-full items-center justify-center gap-2 rounded-full text-sm font-semibold text-fg hover:bg-subtle lg:h-10">
          See all notifications
          <Icon name="arrow-right" size={15} />
        </Link>
      </div>
    </div>
  );
}
