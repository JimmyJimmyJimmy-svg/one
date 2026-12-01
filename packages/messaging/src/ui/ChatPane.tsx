"use client";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { moduleFetch } from "@one/core/client";
import type { SidePaneProps } from "@one/contract";
import { Avatar, Icon, Spinner, cn } from "@one/ui";
import type { MessagePage, MessageView, PersonView, SidebarChannel, SidebarView } from "../lib/views";
import { mergeById } from "../lib/messageList";
import { ChatRealtime, useChatSignals, usePosted } from "./realtime";
import { Composer } from "./Composer";
import { MessageItem, type MessageActions } from "./Message";
import { PendingList, unconfirmed } from "./Pending";
import { landed, resumeFor, useOutgoing } from "./outbox";
import { cachedPage, forgetExcept, load, pin, remember, useCachedPage, usePrefetch } from "./cache";
import { ConversationSections, RowEnd, RowIcon } from "./Sidebar";
import { DayDivider, Intro } from "./Conversation";
import { groupsWith } from "../lib/text";
import { DmPicker } from "./DmPicker";

/**
 * Chat inside the shell's panel (side panel on desktop, full-screen sheet on phones), over whatever page is open.
 * Client-only: everything comes from /api/w/<ws>/messaging/* and the tab's conversation cache, so reopening the
 * panel or a conversation shows it at once. Threads, files and conversation settings open in the full chat.
 */
/** What the shell passes to the panel: contract v1.2 SidePaneProps (frozen). */
export type ChatPaneProps = SidePaneProps;

const LAST = "one.chat.pane.last";
// Last sidebar and member list per workspace+person, so a reopened panel paints its list without waiting.
const sidebarMemo = new Map<string, SidebarView>();
const peopleMemo = new Map<string, PersonView[]>();

export function ChatPane(props: ChatPaneProps) {
  return <ChatRealtime ws={props.ws}><Pane {...props} /></ChatRealtime>;
}

function Pane({ ws, me, close, fullHref, layout }: ChatPaneProps) {
  const key = `${ws}:${me}`;
  const [side, setSide] = useState<SidebarView | null>(() => sidebarMemo.get(key) ?? null);
  const [people, setPeople] = useState<PersonView[]>(() => peopleMemo.get(key) ?? []);
  const [openId, setOpenId] = useState<string | null>(() => {
    try { return sessionStorage.getItem(`${LAST}:${key}`); } catch { return null; }
  });
  const [failed, setFailed] = useState(false);
  useEffect(() => resumeFor(me), [me]);

  const refreshSide = useCallback(() => {
    moduleFetch<SidebarView>(ws, "messaging", "sidebar").then((v) => { sidebarMemo.set(key, v); setSide(v); setFailed(false); }).catch(() => setFailed(true));
  }, [ws, key]);
  useEffect(() => {
    refreshSide();
    moduleFetch<{ members: PersonView[] }>(ws, "messaging", "members").then((r) => { peopleMemo.set(key, r.members); setPeople(r.members); }).catch(() => undefined);
  }, [ws, key, refreshSide]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topics = useMemo(() => (side ? [`messaging:me:${me}`, ...side.channels.filter((c) => !c.archived).slice(0, 40).map((c) => `messaging:channel:${c.id}`)] : []), [side, me]);
  useChatSignals(topics, (m) => {
    const d = m.data as { t?: string };
    if (m.channel.startsWith("messaging:channel:") && d.t === "update") return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(refreshSide, 400);
  });

  const open = (id: string | null) => {
    setOpenId(id);
    try { if (id) sessionStorage.setItem(`${LAST}:${key}`, id); else sessionStorage.removeItem(`${LAST}:${key}`); } catch { /* private mode */ }
  };
  const current = side?.channels.find((c) => c.id === openId) ?? null;
  // A remembered conversation the person has since left: back to the list.
  useEffect(() => { if (side && openId && !current) open(null); });
  useEffect(() => { if (side) forgetExcept(ws, me, new Set(side.channels.map((c) => c.id))); }, [ws, me, side]);
  usePrefetch(ws, me, side ? side.channels.filter((c) => !c.archived && c.id !== openId).sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0)).map((c) => c.id) : [], 4);

  const meView = useMemo<PersonView>(() => people.find((p) => p.id === me) ?? side?.me ?? { id: me, name: "You", kind: "user", avatarUrl: null }, [people, me, side]);
  const base = fullHref.replace(/\/$/, "");

  return (
    <div className={cn("flex h-full min-h-0 flex-col bg-surface", layout === "sheet" && "px-3 pb-3")} aria-label="Chat panel" role="region">
      <header className={cn("flex h-14 shrink-0 items-center gap-1", layout === "sheet" ? "md:px-[max(0rem,calc((100%_-_36rem)/2))]" : "-mt-1 pl-1")}>
        {openId ? (
          <button type="button" onClick={() => open(null)} aria-label="All conversations" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fg hover:bg-subtle lg:h-9 lg:w-9"><Icon name="arrow-left" size={18} /></button>
        ) : null}
        <div className="min-w-0 flex-1 px-1">
          <h2 className="truncate font-display text-xl font-medium text-fg">{current ? titleOf(current) : "Chat"}</h2>
          {current ? <PaneSubtitle ws={ws} me={me} id={current.id} /> : null}
        </div>
        <Link prefetch={false} href={openId ? `${base}/c/${openId}` : base} onClick={close} className="flex h-11 shrink-0 items-center rounded-full px-3 text-[13px] font-semibold text-fg hover:bg-subtle lg:h-9">Open full chat</Link>
        <button type="button" onClick={close} aria-label="Close chat" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-subtle text-fg hover:bg-border lg:h-9 lg:w-9"><Icon name="x" size={18} /></button>
      </header>
      {openId ? (
        <div className={cn("flex min-h-0 flex-1 flex-col", layout === "sheet" && "md:mx-auto md:w-full md:max-w-[36rem]")}>
          <PaneConversation key={openId} ws={ws} base={base} me={me} meView={meView} people={people} id={openId} summary={current} close={close} />
        </div>
      ) : side ? (
        <PaneList ws={ws} me={me} base={base} close={close} canCreate={side.canCreate} canBrowse={side.canBrowse} channels={side.channels} onOpen={open} wide={layout === "sheet"} />
      ) : (
        <div className="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted">
          {failed ? <>Couldn't load conversations. <button type="button" onClick={refreshSide} className="font-medium text-accent hover:underline">Try again</button></> : <><Spinner /> Loading conversations…</>}
        </div>
      )}
    </div>
  );
}

// How the pane was opened (K16): the "Jump to…" field takes focus on open, but shows its focus ring only when the
// open came from the keyboard. A text input always matches :focus-visible after programmatic focus, so CSS alone
// cannot tell. A mouse/touch click leaves the opener focused without :focus-visible; a keyboard press leaves it
// :focus-visible. If nothing is focused, fall back to the last input seen on the page.
let lastInput: "key" | "pointer" | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", () => { lastInput = "key"; }, true);
  document.addEventListener("pointerdown", () => { lastInput = "pointer"; }, true);
}
function openedByPointer(): boolean {
  const a = document.activeElement;
  if (a && a !== document.body) { try { return !a.matches(":focus-visible"); } catch { /* no :focus-visible support */ } }
  return lastInput === "pointer";
}

const titleOf = (c: SidebarChannel) => (c.kind === "public" || c.kind === "private" ? `#${c.name}` : c.name);

function PaneList({ ws, me, base, close, canCreate, canBrowse, channels, onOpen, wide }: { ws: string; me: string; base: string; close(): void; canCreate: boolean; canBrowse: boolean; channels: SidebarChannel[]; onOpen: (id: string) => void; wide: boolean }) {
  const [q, setQ] = useState("");
  const [dmOpen, setDmOpen] = useState(false);
  const [focusOnOpen] = useState(() => typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches);
  // No ring on the field when a mouse opened the pane; it returns on the first key press or once focus leaves.
  const [quietRing, setQuietRing] = useState(() => focusOnOpen && openedByPointer());
  const plus = "-mr-2 flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg lg:mr-0 lg:h-8 lg:w-8";
  const matches = q.trim() ? channels.filter((c) => c.name.toLowerCase().includes(q.trim().toLowerCase().replace(/^#/, ""))) : null;
  const row = (c: SidebarChannel) => {
    const unread = c.unread > 0 && !c.muted;
    const dm = c.kind === "dm" || c.kind === "group_dm";
    return (
      <li key={c.id}>
        <button type="button" onClick={() => onOpen(c.id)} data-chat-id={c.id} className={cn("flex h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm hover:bg-subtle focus-visible:outline-offset-[-2px] lg:h-9", unread ? "font-semibold text-fg" : c.muted ? "text-faint" : "text-fg")}>
          <RowIcon c={c} />
          <span className="min-w-0 flex-1 truncate">{c.name}</span>
          <RowEnd c={c} />
        </button>
      </li>
    );
  };
  return (
    // A full-screen sheet on a tablet is wide: keep the list at a readable width instead of stretching it.
    <div className="min-h-0 flex-1 overflow-y-auto py-2">
      <div className={cn(wide && "mx-auto w-full max-w-xl")}>
        <div className="px-1.5 pb-3">
          <label className="relative block">
            <span className="sr-only">Jump to a conversation</span>
            <Icon name="search" size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Jump to…" autoFocus={focusOnOpen}
              onKeyDown={(e) => { setQuietRing(false); if (e.key === "Enter" && matches?.[0]) { e.preventDefault(); onOpen(matches[0].id); } }}
              onBlur={() => setQuietRing(false)}
              className={cn("h-11 w-full rounded-full border border-control bg-surface pl-9 pr-3 text-sm placeholder:text-faint lg:h-10", quietRing ? "focus-visible:outline-none" : "focus-visible:border-accent")} />
          </label>
        </div>
        {matches ? (
          <div className="mb-3 px-2">
            <h3 className="mb-1 px-1.5 text-2xs font-semibold text-muted">Results <span className="font-normal text-faint">{matches.length}</span></h3>
            <ul className="space-y-0.5">{matches.map(row)}</ul>
            {!matches.length ? <p className="px-2 py-2 text-sm text-muted">No conversation matches.</p> : null}
          </div>
        ) : (
          // Same actions as the full chat list; creating and browsing open in the full chat.
          <ConversationSections
            channels={channels} currentId={null} row={row} size="pane" onNewDm={() => setDmOpen(true)}
            channelsAction={canCreate ? <Link prefetch={false} href={`${base}/new`} onClick={close} aria-label="Create a channel" title="Create a channel" className={plus}><Icon name="plus" size={15} /></Link> : null}
            channelsFooter={canBrowse ? (
              <li><Link prefetch={false} href={`${base}/browse`} onClick={close} className="flex h-11 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px] lg:h-9">
                <Icon name="search" size={15} /> Browse channels
              </Link></li>
            ) : null}
          />
        )}
      </div>
      <DmPicker ws={ws} base={base} open={dmOpen} onClose={() => setDmOpen(false)} meId={me} />
    </div>
  );
}

/** Topic and member count under the panel title, from the cached conversation page (shown once it is loaded). */
function PaneSubtitle({ ws, me, id }: { ws: string; me: string; id: string }) {
  const page = useCachedPage(ws, me, id);
  const c = page?.channel;
  if (!c) return null;
  const dm = c.kind === "dm" || c.kind === "group_dm";
  const parts = [!dm && c.topic ? c.topic : "", `${c.memberCount} ${c.memberCount === 1 ? "member" : "members"}`].filter(Boolean);
  return <p className="truncate text-2xs text-muted">{parts.join(" · ")}</p>;
}


function PaneConversation({ ws, base, me, meView, people, id, summary, close }: { ws: string; base: string; me: string; meView: PersonView; people: PersonView[]; id: string; summary: SidebarChannel | null; close(): void }) {
  // The tab's cache is this view's only copy: shown at once when present, and the newest page is reloaded into it
  // on every open (newer messages, edits, deletions, channel settings).
  const page = useCachedPage(ws, me, id);
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastRead = useRef(0);
  const messages = useMemo(() => page?.messages ?? [], [page]);
  const maxSeq = messages.length ? messages[messages.length - 1]!.seq : 0;

  // Pinned while on screen: never evicted or forgotten under it.
  useEffect(() => pin(id), [id]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    void load(ws, me, id).then((p) => {
      if (!live) return;
      if (p === "gone") setError("This conversation couldn't be opened. It may be private, or it was removed.");
      else if (!p && !cachedPage(ws, me, id)) setError("Couldn't load this conversation.");
      else setError(null);
    });
    return () => { live = false; };
  }, [ws, me, id, retry]);
  useEffect(() => { if (page) lastRead.current = Math.max(lastRead.current, page.channel.lastReadSeq); }, [page]);
  useEffect(() => {
    const keys = new Set(messages.map((m) => m.clientKey).filter((k): k is string => !!k));
    if (keys.size) landed(keys);
  }, [messages]);

  const update = useCallback((f: (list: MessageView[]) => MessageView[]) => {
    const cur = cachedPage(ws, me, id);
    if (cur) remember(ws, me, { ...cur, messages: f(cur.messages) });
    else void load(ws, me, id); // not loaded yet (or lost): the fresh page will include it
  }, [ws, me, id]);
  const add = useCallback((list: MessageView[]) => update((l) => mergeById(l, list.filter((m) => !m.threadRootId || m.alsoInChannel))), [update]);
  const fetchNew = useCallback(async () => {
    const r = await moduleFetch<MessagePage>(ws, "messaging", `channels/${id}?after=${maxSeq}`).catch(() => null);
    if (r?.messages.length) add(r.messages);
  }, [ws, id, maxSeq, add]);
  usePosted(id, (m) => { atBottom.current = true; add([m]); });
  useChatSignals([`messaging:channel:${id}`], (m) => {
    const d = m.data as { t?: string; id?: string; rootId?: string | null };
    if (d.t === "update" && d.id) {
      // The parent too: a changed reply changes its reply count (a deleted parent with none left drops out).
      for (const mid of d.rootId ? [d.id, d.rootId] : [d.id]) {
        void moduleFetch<{ message: MessageView }>(ws, "messaging", `messages/${mid}`).then((r) => add([r.message])).catch(() => undefined);
      }
    } else void fetchNew();
  });

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  });
  const markRead = useCallback(() => {
    if (!page?.channel.isMember || maxSeq <= lastRead.current || document.visibilityState !== "visible" || !atBottom.current) return;
    lastRead.current = maxSeq;
    void moduleFetch(ws, "messaging", `channels/${id}/read`, { method: "POST", body: JSON.stringify({ seq: maxSeq }) }).catch(() => undefined);
  }, [ws, id, page, maxSeq]);
  useEffect(() => { markRead(); }, [markRead]);

  const outgoing = useOutgoing(id, null);
  const actions: MessageActions = {
    ws, base, me,
    onChanged: (m) => add([m]),
    onRemoved: (mid) => update((l) => l.filter((x) => x.id !== mid)),
    // Threads open in the full chat (the panel shows one conversation at a time).
    onThread: (m) => { close(); window.location.assign(`${base}/c/${id}/t/${m.threadRootId ?? m.id}`); },
  };
  const channel = page?.channel;
  const dm = (channel?.kind ?? summary?.kind) === "dm" || (channel?.kind ?? summary?.kind) === "group_dm";
  const name = channel?.name ?? summary?.name ?? "";
  const where = dm ? name : `#${name}`;
  const mentionable = useMemo(() => people.filter((p) => p.id !== me), [people, me]);

  if (error && (!page || !error.startsWith("Couldn't load"))) return <p className="flex-1 p-6 text-sm text-muted">{error} {error.startsWith("Couldn't load") ? <button type="button" onClick={() => setRetry((n) => n + 1)} className="font-medium text-accent hover:underline">Try again</button> : null}</p>;
  return (
    <section aria-label={dm ? `Conversation with ${name}` : `#${name}`} aria-busy={page ? undefined : "true"} className="flex min-h-0 flex-1 flex-col">
      <div ref={scroller} role="log" aria-live="polite" aria-relevant="additions" className="-mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain py-2"
        onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (atBottom.current) markRead(); }}>
        <div aria-hidden className="mt-auto" />
        {page ? (
          <>
            {page.hasMore ? <p className="px-4 py-2 text-center text-2xs text-faint"><Link prefetch={false} href={`${base}/c/${id}`} onClick={close} className="hover:underline">Earlier messages are in the full chat</Link></p> : <Intro channel={page.channel} />}
            {messages.map((m, i) => {
              const prev = messages[i - 1];
              const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
              return (
                <div key={m.id}>
                  {newDay ? <DayDivider at={m.createdAt} /> : null}
                  <MessageItem m={m} compact={!newDay && groupsWith(prev, m)} actions={actions} />
                </div>
              );
            })}
          </>
        ) : <div className="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted"><Spinner /> Opening {where}…</div>}
        <PendingList items={unconfirmed(outgoing, messages)} me={me} />
      </div>
      <div className="shrink-0 pt-1">
        {!channel ? (
          <p className="h-11" aria-hidden />
        ) : channel.canPost && channel.isMember ? (
          <Composer key={id} ws={ws} channelId={id} people={mentionable} placeholder={`Message ${where}`} me={meView} where={where} autoFocus />
        ) : (
          <p className="rounded-[16px] bg-subtle px-4 py-3 text-center text-sm text-muted">
            {channel.canPost ? <>Join <Link prefetch={false} href={`${base}/c/${id}`} onClick={close} className="font-medium text-accent hover:underline">{where}</Link> in the full chat to post.</> : channel.archived ? "This channel is archived." : "You can read this conversation but not post in it."}
          </p>
        )}
      </div>
    </section>
  );
}
