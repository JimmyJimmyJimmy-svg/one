"use client";
import { useEffect, useSyncExternalStore } from "react";
import type { MessagePage, MessageView } from "../lib/views";

/**
 * Conversations this tab has already seen, so opening one again (or switching to it) shows its messages at once
 * while the live copy loads. Filled by every conversation on screen (only when it shows the newest messages) and by
 * a background prefetch of the top of the sidebar. In memory only (never written to storage: messages can be
 * private), per workspace and person, capped. A cached copy is shown, never trusted: every open reloads the newest
 * page and replaces the entry (newer messages, edits, deletions, reactions, channel settings); a conversation that
 * can no longer be opened is forgotten.
 */
type Entry = { page: MessagePage; at: number };
const MAX = 40;
const KEEP = 50; // newest messages kept per conversation
let scope = "";
const entries = new Map<string, Entry>();
const subs = new Set<() => void>();
let version = 0;
const emit = () => { version++; for (const s of subs) s(); };

function inScope(ws: string, me: string) {
  const k = `${ws}:${me}`;
  if (scope !== k) { scope = k; entries.clear(); inflight.clear(); }
}

export function remember(ws: string, me: string, page: MessagePage) {
  inScope(ws, me);
  const id = page.channel.id;
  const messages = page.messages.length > KEEP ? page.messages.slice(-KEEP) : page.messages;
  entries.delete(id); // re-insert = most recent
  entries.set(id, { page: { ...page, messages, hasMore: page.hasMore || messages.length < page.messages.length }, at: Date.now() });
  // Evict the least recently used, never a pinned one (a conversation on screen in the panel).
  for (const k of [...entries.keys()]) { if (entries.size <= MAX) break; if (!pinned.has(k)) entries.delete(k); }
  emit();
}

/** Conversations on screen: never evicted or forgotten while pinned (count per pinner). */
const pinned = new Map<string, number>();
export function pin(channelId: string) {
  pinned.set(channelId, (pinned.get(channelId) ?? 0) + 1);
  return () => { const n = (pinned.get(channelId) ?? 1) - 1; if (n <= 0) pinned.delete(channelId); else pinned.set(channelId, n); };
}

/**
 * A fresh newest page from the server, merged into what is cached: the server's copies win, and messages newer than
 * the page (posted or received while the request was in flight) are kept, so nothing on screen disappears.
 */
function rememberFresh(ws: string, me: string, page: MessagePage) {
  const cur = entries.get(page.channel.id)?.page;
  if (!cur) return remember(ws, me, page);
  const top = page.messages.length ? page.messages[page.messages.length - 1]!.seq : 0;
  const ids = new Set(page.messages.map((m) => m.id));
  const newer = cur.messages.filter((m) => m.seq > top && !ids.has(m.id));
  remember(ws, me, { ...page, messages: [...page.messages, ...newer] });
}

export function cachedPage(ws: string, me: string, channelId: string): MessagePage | null {
  inScope(ws, me);
  return entries.get(channelId)?.page ?? null;
}

/** `force`: the server said it can no longer be opened; drop it even if it is on screen. */
export function forget(channelId: string, opts: { force?: boolean } = {}) {
  if ((opts.force || !pinned.has(channelId)) && entries.delete(channelId)) emit();
}
/** Drop cached conversations that are no longer in the person's list (left, removed, archived away). */
export function forgetExcept(ws: string, me: string, keep: Set<string>) {
  inScope(ws, me);
  let changed = false;
  for (const id of [...entries.keys()]) if (!keep.has(id) && !pinned.has(id)) { entries.delete(id); changed = true; }
  if (changed) emit();
}

const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
/** Re-renders when the cache changes; returns the cached page for one conversation. */
export function useCachedPage(ws: string, me: string, channelId: string | null): MessagePage | null {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return channelId ? cachedPage(ws, me, channelId) : null;
}

const inflight = new Map<string, Promise<MessagePage | "gone" | null>>();
/**
 * Load the newest page of a conversation into the cache (one request per conversation at a time). Returns the page,
 * "gone" when the server says it cannot be opened (403/404: forgotten), or null on a passing failure (kept).
 */
export function load(ws: string, me: string, channelId: string): Promise<MessagePage | "gone" | null> {
  inScope(ws, me);
  let p = inflight.get(channelId);
  if (!p) {
    p = fetch(`/api/w/${encodeURIComponent(ws)}/messaging/channels/${channelId}`, { headers: { "content-type": "application/json" } })
      .then(async (res): Promise<MessagePage | "gone" | null> => {
        if (res.status === 403 || res.status === 404) { forget(channelId, { force: true }); return "gone"; }
        if (!res.ok) return null;
        const page = (await res.json()) as MessagePage;
        if (scope === `${ws}:${me}`) rememberFresh(ws, me, page);
        return page;
      })
      .catch(() => null)
      .finally(() => inflight.delete(channelId));
    inflight.set(channelId, p);
  }
  return p;
}

/**
 * After the view settles, load the conversations the person is most likely to open next (unread first, then most
 * recent) that are not cached yet, one at a time (each request holds database connections the person's own clicks need),
 * while the tab is visible and `active` (e.g. the list is on screen). Stops at `max`.
 */
export function usePrefetch(ws: string, me: string, ids: string[], max = 5, active = true) {
  const key = active ? ids.join(",") : "";
  useEffect(() => {
    let stop = false;
    const todo = key ? key.split(",").filter((id) => !cachedPage(ws, me, id)).slice(0, max) : [];
    if (!todo.length) return;
    const run = async () => {
      while (!stop && todo.length) {
        if (document.visibilityState !== "visible") return;
        const id = todo.shift()!;
        if (!cachedPage(ws, me, id)) await load(ws, me, id);
      }
    };
    const w = window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number };
    const idle = (cb: () => void) => (w.requestIdleCallback ? w.requestIdleCallback(cb, { timeout: 1500 }) : window.setTimeout(cb, 300));
    const t = window.setTimeout(() => idle(() => void run()), 400);
    return () => { stop = true; window.clearTimeout(t); };
  }, [ws, me, key, max]);
}
