"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";

/**
 * The conversation the user just asked for, while its page is still loading (W2 M3: on a slow connection the old
 * conversation stayed on screen for seconds and a message typed meanwhile went to it). Set on a click of any link to
 * another conversation, on back/forward, or by code that navigates to one; cleared when that conversation mounts or
 * the user goes somewhere else. Components render the opening conversation at once and bind the box to it; a
 * message sent from that box goes straight to that conversation (W2 checker 4: queuing it lost messages).
 */
export type Opening = { id: string; name: string; kind: string; url: string; at: number };

let state: Opening | null = null;
const subs = new Set<() => void>();
const emit = () => { for (const s of subs) s(); };
const CONVO = /\/c\/([0-9a-f-]{36})(?=[/?#]|$)/i;

export function startOpening(o: { id: string; name?: string; kind?: string; url?: string }) {
  const link = typeof document !== "undefined" ? document.querySelector<HTMLElement>(`a[data-chat-id="${o.id}"]`) : null;
  state = { id: o.id, name: o.name || link?.dataset.chatName || "", kind: o.kind || link?.dataset.chatKind || "", url: o.url ?? link?.getAttribute("href") ?? "", at: Date.now() };
  emit();
}
export function getOpening(): Opening | null {
  return state;
}
export function clearOpening(id?: string) {
  if (!state || (id && state.id !== id)) return;
  state = null;
  emit();
}

/** Where a same-tab navigation to `path` goes: a conversation id, or null for anywhere else. */
export function conversationIn(path: string): string | null {
  return path.match(CONVO)?.[1] ?? null;
}

let installed = false;
function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  // Capture phase: runs before the link's own handler starts the (possibly slow) client navigation.
  document.addEventListener("click", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
    const url = new URL(a.href, window.location.href);
    if (url.origin !== window.location.origin) return;
    if (url.pathname === window.location.pathname && url.search === window.location.search) {
      // Back to the page on screen while another conversation is opening. A link to the same address is a no-op for
      // the router, so the navigation in flight would land later and replace this page; a full reload loses what the
      // user types before the page is live (W2 checker 4). So navigate to this same page under a one-off address
      // (a newer navigation supersedes the one in flight); the marker is removed again once it lands.
      if (state) {
        e.preventDefault();
        e.stopPropagation();
        state = null;
        emit();
        url.searchParams.set(BACK, Date.now().toString(36));
        if (navigate) navigate(url.pathname + url.search);
        else window.location.assign(url.href);
      }
      return;
    }
    const id = conversationIn(url.pathname);
    if (!id || !url.pathname.includes("/messaging/")) return clearOpening();
    startOpening({ id, name: a.dataset.chatName, kind: a.dataset.chatKind, url: url.pathname + url.search });
  }, true);
  // Back / forward: the address has already changed when this fires.
  window.addEventListener("popstate", () => {
    const id = conversationIn(window.location.pathname);
    if (id && window.location.pathname.includes("/messaging/")) startOpening({ id, url: window.location.pathname + window.location.search });
    else clearOpening();
  });
}

const subscribe = (cb: () => void) => { install(); subs.add(cb); return () => { subs.delete(cb); }; };

/** The conversation being opened instead of `currentId` (null: none, or it is this one), plus a slow flag after 12 s. */
export function useOpening(currentId: string | null): { opening: Opening | null; slow: boolean; stale: boolean; repair: boolean } {
  const s = useSyncExternalStore(subscribe, () => state, () => null);
  // W2_FIX_5: Next.js can paint a conversation the user already left. A conversation page whose link was prefetched
  // (or that was the first page loaded) is shown at once and its body is fetched in a separate request; a newer click
  // does not cancel it, and when it lands (late, on a slow connection) it replaces whatever is on screen while the
  // address stays on the newer conversation. So the address is the truth: a page whose conversation differs from the
  // address is stale, and the address's conversation is shown instead (Conversation reloads the address's page).
  const urlId = conversationIn(usePathname() ?? "");
  const pageOk = !currentId || !urlId || urlId === currentId;
  const stale = !pageOk;
  const standIn = useMemo(() => (stale && urlId ? fromLink(urlId) : null), [stale, urlId]);
  // The conversation last asked for wins; if nothing is opening and the page is stale, the address's conversation.
  const opening = s && (s.id !== currentId || !pageOk) ? s : !s ? standIn : null;
  // Asked for the conversation already on screen (thread back/forward, a link into it): nothing is opening. Not while
  // the page is stale: then the click is for a page that is not really on screen yet, and it opens like any other.
  useEffect(() => { if (s && s.id === currentId && pageOk) clearOpening(s.id); }, [s, currentId, pageOk]);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!opening) return;
    const t = setTimeout(() => setSlow(true), Math.max(0, 12_000 - (Date.now() - opening.at)));
    return () => clearTimeout(t);
  }, [opening]);
  return { opening, slow, stale, repair: stale && !s };
}

/** A stand-in for conversation `id` from its sidebar link (name/kind empty if it has none, e.g. a DM not listed). */
function fromLink(id: string): Opening {
  const link = typeof document !== "undefined" ? document.querySelector<HTMLElement>(`a[data-chat-id="${id}"]`) : null;
  return { id, name: link?.dataset.chatName || "", kind: link?.dataset.chatKind || "", url: link?.getAttribute("href") ?? "", at: Date.now() };
}

const BACK = "back";
let navigate: ((href: string) => void) | null = null;
/** Lets the click handler above use the app's router (client navigation instead of a page load). */
export function useChatNavigation() {
  const router = useRouter();
  useEffect(() => {
    const go = (href: string) => router.push(href, { scroll: false });
    navigate = go;
    // Landed via the one-off address: show the plain one again.
    const u = new URL(window.location.href);
    if (u.searchParams.has(BACK)) {
      u.searchParams.delete(BACK);
      // Next's own state, so Next does not treat this as a navigation (that would discard one the user started since).
      window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
    }
    return () => { if (navigate === go) navigate = null; };
  });
}

/**
 * The page of conversation `id` arrived. It ends the opening only if it is the conversation asked for: a late page of
 * one the user already left must not end (and so replace) the newer one still opening (W2_FIX_5).
 */
export function useOpened(id: string) {
  useEffect(() => { clearOpening(id); }, [id]);
}

/**
 * While the page on screen is stale (see useOpening) and no other conversation is opening, fetch the address's page
 * again: at once, then every 4 s while still stale (a navigation, back/forward or thread link discards a pending
 * refresh). While another conversation is opening its navigation replaces the page anyway, so nothing is sent.
 */
export function useRepairStale(repair: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!repair) return;
    router.refresh();
    const t = setInterval(() => router.refresh(), 4000);
    return () => clearInterval(t);
  }, [repair, router]);
}

export const draftKeyOf = (channelId: string, rootId?: string) => `one-chat-draft:${channelId}:${rootId ?? ""}`;
