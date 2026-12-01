"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { moduleFetch } from "@one/core/client";
import { useChatSignals, usePosted } from "./realtime";
import { AI_ASK_LABEL, AI_COMING_TEXT, Avatar, Button, Icon, Markdown, Spinner, cn, toast } from "@one/ui";
import type { MessagePage, MessageView, PersonView } from "../lib/views";
import { mergeById } from "../lib/messageList";
import { Composer } from "./Composer";
import { MessageItem, type MessageActions } from "./Message";
import { DetailsPanel } from "./Details";
import { TYPING_MS, dayLabel, typingSince } from "./format";
import { aiRefusal } from "../lib/failure";
import { groupsWith } from "../lib/text";
import { useChatNavigation, useOpened, useOpening, useRepairStale, type Opening } from "./switching";
import { PendingList, unconfirmed } from "./Pending";
import { landed, recentlyPosted, resumeFor, useOutgoing, useRecentlyPosted } from "./outbox";
import { load, pin, remember, useCachedPage } from "./cache";

type Signal = { t: "new" | "reply" | "update" | "channel"; id?: string; rootId?: string | null; seq?: number; alsoInChannel?: boolean };
type ThreadData = { root: MessageView; replies: MessageView[]; following: boolean };


export function Conversation({ ws, base, me, initial, people, panel, focusId }: {
  ws: string; base: string; me: string; initial: MessagePage; people: PersonView[]; panel: { kind: "thread"; rootId: string } | { kind: "details" } | null; focusId: string | null;
}) {
  const router = useRouter();
  const channel = initial.channel;
  // Plus anything this tab posted here recently: the page may come from a cache made before it (W2 checker 4 m3).
  const [messages, setMessages] = useState(() => mergeById(initial.messages, recentlyPosted(initial.channel.id).filter((m) => !m.threadRootId || m.alsoInChannel)));
  const [hasMore, setHasMore] = useState(initial.hasMore);
  const [side, setSide] = useState(panel);
  const [thread, setThread] = useState<ThreadData | null>(null);
  const typingOffset = useRef<number | null>(null);
  const [typers, setTypers] = useState<Record<string, { name: string; at: number; rootId: string | null }>>({});
  const [highlight, setHighlight] = useState(focusId);
  const [summary, setSummary] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastRead = useRef(channel.lastReadSeq);
  // Another conversation was clicked and its page is loading: show that one at once, never this one (W2 M3).
  useOpened(channel.id);
  useChatNavigation();
  const { opening, slow, repair } = useOpening(channel.id);
  useRepairStale(repair);
  const outgoing = useOutgoing(channel.id, null);
  useEffect(() => resumeFor(me), [me]);
  const meView = useMemo<PersonView>(() => people.find((p) => p.id === me) ?? { id: me, name: "You", kind: "user", avatarUrl: null }, [people, me]);
  const firstUnread = useRef<number | null>(initial.messages.find((m) => m.seq > channel.lastReadSeq && m.author.id !== me)?.seq ?? null);

  // Keyed by channel id, so a new `initial` here is a refresh of the same channel: merge (server copies win),
  // never replace, or a message posted after the snapshot was taken would vanish until the next event.
  useEffect(() => {
    setMessages((l) => mergeById(l, initial.messages));
    setHasMore(initial.hasMore);
    lastRead.current = initial.channel.lastReadSeq;
  }, [initial]);
  useEffect(() => setSide(panel), [panel]);

  // Keep this tab's copy of the conversation current, so coming back to it (or opening it in the chat panel) is
  // instant. Only a view that shows the newest messages: one opened around an older message (?m=) is a slice of
  // history, and caching it would show that slice as the latest.
  const tail = useRef(!focusId);
  useEffect(() => {
    if (tail.current) remember(ws, me, { channel, messages, hasMore });
  }, [ws, me, channel, messages, hasMore]);

  const maxSeq = messages.length ? messages[messages.length - 1]!.seq : 0;
  useEffect(() => {
    const keys = new Set(messages.map((m) => m.clientKey).filter((k): k is string => !!k));
    if (keys.size) landed(keys);
  }, [messages]);

  // Scroll: to the focused message, else to the bottom; keep pinned to bottom when new messages arrive.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (highlight) {
      document.getElementById(`m-${highlight}`)?.scrollIntoView({ block: "center" });
      return;
    }
    if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, highlight, outgoing]);
  useEffect(() => {
    if (!highlight) return;
    const t = setTimeout(() => setHighlight(null), 4000);
    return () => clearTimeout(t);
  }, [highlight]);

  const markRead = useCallback(() => {
    // Not on screen (e.g. the chat home on a phone renders this hidden): never mark read.
    if (!channel.isMember || maxSeq <= lastRead.current || document.visibilityState !== "visible" || !atBottom.current || scroller.current?.offsetParent === null) return;
    lastRead.current = maxSeq;
    void moduleFetch(ws, "messaging", `channels/${channel.id}/read`, { method: "POST", body: JSON.stringify({ seq: maxSeq }) }).catch(() => undefined);
  }, [ws, channel.id, channel.isMember, maxSeq]);
  // Shown later without a window resize (page area widened when the shell's side panel closes): mark read then.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => markRead());
    ro.observe(el);
    return () => ro.disconnect();
  }, [markRead]);
  useEffect(() => {
    markRead();
    document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [markRead]);

  const fetchNew = useCallback(async () => {
    const r = await moduleFetch<MessagePage>(ws, "messaging", `channels/${channel.id}?after=${maxSeq}`);
    if (r.messages.length) {
      setMessages((l) => mergeById(l, r.messages));
      // Someone who just posted has stopped typing (their last typing signal may still be fresh).
      const posted = new Set(r.messages.map((m) => m.author.id));
      setTypers((x) => (Object.keys(x).some((k) => posted.has(k)) ? Object.fromEntries(Object.entries(x).filter(([k]) => !posted.has(k))) : x));
    }
  }, [ws, channel.id, maxSeq]);
  // The page snapshot can predate a post that landed while it loaded (live signals only start once this
  // view is subscribed): catch up once on open.
  const caughtUp = useRef(false);
  useEffect(() => {
    if (caughtUp.current) return;
    caughtUp.current = true;
    void fetchNew().catch(() => undefined);
  }, [fetchNew]);
  // Every post from this tab is confirmed through here (see outbox), whichever box sent it.
  usePosted(channel.id, (m) => {
    atBottom.current = true;
    if (!m.threadRootId || m.alsoInChannel) setMessages((l) => mergeById(l, [m]));
    if (m.threadRootId) setThread((t) => (t && t.root.id === m.threadRootId ? { ...t, following: t.following || m.author.id === me, replies: mergeById(t.replies, [m]) } : t));
  });
  const refetchOne = useCallback(async (id: string) => {
    const r = await moduleFetch<{ message: MessageView }>(ws, "messaging", `messages/${id}`).catch(() => null);
    if (!r) return;
    setMessages((l) => (l.some((m) => m.id === id) ? mergeById(l, [r.message]) : l));
    setThread((t) => (t ? { ...t, root: t.root.id === id ? r.message : t.root, replies: t.replies.map((m) => (m.id === id ? r.message : m)) } : t));
  }, [ws]);
  const loadThread = useCallback(async (rootId: string) => {
    try {
      const t = await moduleFetch<ThreadData>(ws, "messaging", `messages/${rootId}/thread`);
      setThread(t);
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
      setSide(null);
    }
  }, [ws]);
  useEffect(() => {
    if (side?.kind === "thread") void loadThread(side.rootId);
    else setThread(null);
  }, [side, loadThread]);

  useChatSignals<Signal | { who: string; name: string; rootId: string | null }>([`messaging:channel:${channel.id}`, `messaging:typing:${channel.id}`], (msg) => {
    if (msg.channel.startsWith("messaging:typing:")) {
      const d = msg.data as { who: string; name: string; rootId: string | null; at?: number };
      const [at, offset] = typingSince(d.at, Date.now(), typingOffset.current);
      typingOffset.current = offset;
      if (d.who !== me && at !== null) setTypers((x) => ({ ...x, [d.who]: { name: d.name, at, rootId: d.rootId } }));
      return;
    }
    const d = msg.data as Signal;
    if (d.t === "new") void fetchNew();
    else if (d.t === "update" && d.id) {
      void refetchOne(d.id);
      // A reply changed (e.g. deleted): its parent's reply count did too (a deleted parent with none left drops out).
      if (d.rootId) void refetchOne(d.rootId);
    }
    else if (d.t === "reply" && d.rootId) {
      void refetchOne(d.rootId);
      if (d.alsoInChannel) void fetchNew();
      if (side?.kind === "thread" && side.rootId === d.rootId) void loadThread(d.rootId);
    } else if (d.t === "channel") router.refresh();
  });
  useEffect(() => {
    const t = setInterval(() => setTypers((x) => Object.fromEntries(Object.entries(x).filter(([, v]) => Date.now() - v.at < TYPING_MS))), 1000);
    return () => clearInterval(t);
  }, []);

  const openThread = (m: MessageView) => {
    setSide({ kind: "thread", rootId: m.id });
    window.history.pushState(null, "", `${base}/c/${channel.id}/t/${m.id}`);
  };
  const closeSide = () => {
    setSide(null);
    window.history.pushState(null, "", `${base}/c/${channel.id}`);
  };
  const openDetails = () => {
    setSide({ kind: "details" });
    window.history.pushState(null, "", `${base}/c/${channel.id}/info`);
  };

  const actions: MessageActions = {
    ws, base, me,
    onThread: openThread,
    onChanged: (nm) => {
      setMessages((l) => (l.some((m) => m.id === nm.id) ? mergeById(l, [nm]) : l));
      setThread((t) => (t ? { ...t, root: t.root.id === nm.id ? nm : t.root, replies: t.replies.map((m) => (m.id === nm.id ? nm : m)) } : t));
    },
  };


  const loadOlder = async () => {
    const first = messages[0];
    if (!first) return;
    const el = scroller.current;
    const prevH = el?.scrollHeight ?? 0;
    const r = await moduleFetch<MessagePage>(ws, "messaging", `channels/${channel.id}?before=${first.seq}`);
    atBottom.current = false;
    setMessages((l) => mergeById(l, r.messages));
    setHasMore(r.hasMore);
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - prevH; });
  };

  const join = async () => {
    try {
      await moduleFetch(ws, "messaging", `channels/${channel.id}/join`, { method: "POST", body: "{}" });
      router.refresh();
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    }
  };

  const catchUp = async () => {
    setSummary("…");
    try {
      const r = await moduleFetch<{ summary: string }>(ws, "messaging", `channels/${channel.id}/catchup`, { method: "POST", body: "{}" });
      setSummary(r.summary);
    } catch (e) {
      setSummary(null);
      const msg = (e as Error).message;
      const refusal = aiRefusal(msg, "Summaries", { text: AI_COMING_TEXT, ask: AI_ASK_LABEL });
      if (refusal) toast(refusal.title, { description: refusal.description, tone: "warning" });
      else toast(msg, { tone: "danger" });
    }
  };

  const mentionable = useMemo(() => people.filter((p) => p.id !== me), [people, me]);
  const typingHere = Object.values(typers).filter((t) => !t.rootId).map((t) => t.name);
  const typingThread = side?.kind === "thread" ? Object.values(typers).filter((t) => t.rootId === side.rootId).map((t) => t.name) : [];
  const dm = channel.kind === "dm" || channel.kind === "group_dm";
  const title = dm ? channel.name : `${channel.name}`;

  if (opening) return <OpeningView key={opening.id} ws={ws} base={base} opening={opening} slow={slow} people={mentionable} me={meView} />;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section aria-label={dm ? `Conversation with ${channel.name}` : `#${channel.name}`} className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-3", side && "hidden [@container(min-width:64rem)]:flex")}>
        <header className="flex min-h-12 shrink-0 items-center gap-2 px-1">
          <Link prefetch={false} href={base} aria-label="Back to conversations" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle [@container(min-width:46rem)]:hidden"><Icon name="arrow-left" size={18} /></Link>
          <button type="button" onClick={openDetails} className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1 text-left hover:bg-surface lg:min-h-10">
            {dm && channel.people?.length === 1 ? <Avatar name={channel.people[0]!.name} src={channel.people[0]!.avatarUrl} size="sm" agent={channel.people[0]!.kind === "agent"} /> : <Icon name={dm ? "users" : channel.kind === "private" ? "lock" : "hash"} size={16} className="shrink-0 text-faint" />}
            <span className="min-w-0">
              <h1 className="truncate font-display text-xl font-medium text-fg">{title}</h1>
              {channel.topic && !side ? <span className="hidden truncate text-2xs text-faint @sm/main:block">{channel.topic}</span> : null}
            </span>
          </button>
          {channel.archived ? <span className="rounded-full bg-subtle px-2.5 py-0.5 text-2xs font-semibold text-muted">Archived</span> : null}
          <button type="button" onClick={catchUp} title="Catch me up: a short summary of what you missed" aria-label="Catch me up" className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full bg-accent-soft px-3.5 text-sm font-semibold text-accent hover:brightness-95 dark:hover:brightness-125 lg:h-9 lg:min-w-9"><Icon name="sparkles" size={16} /><span className="whitespace-nowrap">Catch up</span></button>
          <button type="button" onClick={openDetails} title="Details" aria-label="Conversation details" className="flex h-11 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-muted hover:bg-surface hover:text-fg lg:h-9"><Icon name="users" size={16} /><span>{channel.memberCount}</span></button>
        </header>

        {summary ? (
          <div className="shrink-0 rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm">
            <div className="mb-1 flex items-center justify-between"><span className="flex items-center gap-2 font-semibold text-accent"><Icon name="sparkles" size={16} />Catch up</span><button type="button" aria-label="Close summary" onClick={() => setSummary(null)} className="flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-surface hover:text-fg lg:h-8 lg:w-8"><Icon name="x" size={14} /></button></div>
            <Markdown source={summary} className="max-h-[40vh] overflow-y-auto" />
          </div>
        ) : null}

        <div ref={scroller} className="flex min-h-0 flex-initial flex-col overflow-y-auto overscroll-contain rounded-lg bg-surface px-1.5 py-2 shadow-card" onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (atBottom.current) markRead(); }} role="log" aria-live="polite" aria-relevant="additions">
          {/* The card hugs a short conversation (mist below it, message box at the bottom); long ones fill and scroll. */}
          <div aria-hidden className="mt-auto" />
          {hasMore ? <div className="flex justify-center py-2"><Button size="sm" variant="ghost" onClick={loadOlder}>Load earlier messages</Button></div> : <Intro channel={channel} />}
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
            const compact = !newDay && groupsWith(prev, m);
            return (
              <div key={m.id}>
                {newDay ? <DayDivider at={m.createdAt} /> : null}
                {firstUnread.current === m.seq ? <div className="flex items-center gap-2 px-3 py-1 text-2xs font-semibold text-danger"><span className="h-px flex-1 bg-danger/40" />New<span className="h-px flex-1 bg-danger/40" /></div> : null}
                <MessageItem m={m} compact={compact} highlight={highlight === m.id} actions={actions} />
              </div>
            );
          })}
          <PendingList items={unconfirmed(outgoing, messages)} me={me} />
        </div>

        <div className="mt-auto shrink-0">
          <p className="h-5 truncate px-3 text-2xs text-muted" aria-live="polite">{typingHere.length ? `${typingHere.slice(0, 3).join(", ")} ${typingHere.length === 1 ? "is" : "are"} typing…` : ""}</p>
          {channel.canPost && channel.isMember ? (
            <Composer ws={ws} channelId={channel.id} people={mentionable} placeholder={dm ? `Message ${channel.name}` : `Message #${channel.name}`} me={meView} where={dm ? channel.name : `#${channel.name}`} />
          ) : channel.canPost ? (
            <div className="flex flex-col items-center gap-2 rounded-lg bg-surface p-4 text-sm shadow-card @sm/main:flex-row @sm/main:justify-between">
              <span className="text-muted">You're viewing <strong className="text-fg">#{channel.name}</strong>.</span>
              <Button onClick={join}>Join channel</Button>
            </div>
          ) : (
            <p className="rounded-[16px] bg-subtle px-4 py-3 text-center text-sm text-muted">{channel.archived ? "This channel is archived. You can still read it." : "You can read this conversation but not post in it."}</p>
          )}
        </div>
      </section>

      {side?.kind === "thread" ? (
        <aside aria-label="Thread" className="m-3 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-surface shadow-card [@container(min-width:64rem)]:ml-0 [@container(min-width:64rem)]:w-[420px] [@container(min-width:64rem)]:flex-none [@container(min-width:64rem)]:shrink-0">
          <header className="flex h-14 shrink-0 items-center gap-2 px-2 @md/main:px-3">
            <button type="button" onClick={closeSide} aria-label="Close thread" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg lg:h-9 lg:w-9"><Icon name="arrow-left" size={18} className="[@container(min-width:64rem)]:hidden" /><Icon name="x" size={18} className="hidden [@container(min-width:64rem)]:block" /></button>
            <h2 className="min-w-0 flex-1 truncate font-display text-lg font-medium">Thread <span className="font-sans text-sm font-normal text-faint">{dm ? channel.name : `#${channel.name}`}</span></h2>
            {thread ? (
              <Button size="sm" variant="secondary" onClick={async () => { await moduleFetch(ws, "messaging", `messages/${thread.root.id}/follow`, { method: "POST", body: JSON.stringify({ following: !thread.following }) }); setThread({ ...thread, following: !thread.following }); }}>
                {thread.following ? "Unfollow" : "Follow"}
              </Button>
            ) : null}
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
            {thread ? (
              <>
                <MessageItem m={thread.root} compact={false} inThread actions={{ ...actions, onThread: undefined }} />
                <div className="flex items-center gap-2 px-3 py-2 text-2xs font-semibold text-faint"><span>{thread.replies.length} {thread.replies.length === 1 ? "reply" : "replies"}</span><span className="h-px flex-1 bg-border" /></div>
                {thread.replies.map((m, i) => {
                  const prev = thread.replies[i - 1];
                  const compact = !!prev && prev.author.id === m.author.id && new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < 5 * 60_000;
                  return <MessageItem key={m.id} m={m} compact={compact} inThread actions={{ ...actions, onThread: undefined }} />;
                })}
                <ThreadPending channelId={channel.id} rootId={thread.root.id} me={me} replies={thread.replies} />
              </>
            ) : <p className="p-6 text-sm text-faint">Loading…</p>}
          </div>
          <div className="shrink-0 px-3 pb-3 pt-1">
            <p className="h-5 truncate px-1 text-2xs text-muted">{typingThread.length ? `${typingThread.join(", ")} ${typingThread.length === 1 ? "is" : "are"} typing…` : ""}</p>
            {channel.canPost && channel.isMember && thread ? (
              <Composer ws={ws} channelId={channel.id} rootId={thread.root.id} people={mentionable} placeholder="Reply…" alsoInChannelOption={!dm} autoFocus
                me={meView} where={`the thread in ${dm ? channel.name : `#${channel.name}`}`} />
            ) : null}
          </div>
        </aside>
      ) : null}
      {side?.kind === "details" ? <DetailsPanel ws={ws} base={base} me={me} channelId={channel.id} onClose={closeSide} onOpenMessage={(id) => { closeSide(); setHighlight(id); }} /> : null}
    </div>
  );
}

/** Stand-in for a conversation whose page is still loading. Its box belongs to that conversation and sends to it. */
function OpeningView({ ws, base, opening, slow, people, me }: { ws: string; base: string; opening: Opening; slow: boolean; people: PersonView[]; me: PersonView }) {
  const outgoing = useOutgoing(opening.id, null);
  // Seen before in this tab (or prefetched): show its messages at once, then fetch anything newer.
  const cached = useCachedPage(ws, me.id, opening.id);
  // Seen before in this tab (or prefetched): its messages show at once, and the newest page is reloaded into the
  // cache (newer messages, edits, deletions). Not cached: the page navigation is already loading it; a second
  // request would only compete with it.
  useEffect(() => pin(opening.id), [opening.id]);
  const hadCache = useRef(!!cached);
  useEffect(() => {
    if (hadCache.current) void load(ws, me.id, opening.id);
  }, [ws, me.id, opening.id]);
  // Sent from this box and already confirmed: keep showing them until the conversation itself arrives.
  const sentAll = useRecentlyPosted(opening.id);
  const shown = cached?.messages ?? [];
  const sent = useMemo(() => (shown.length ? sentAll.filter((m) => !shown.some((x) => x.id === m.id)) : sentAll), [sentAll, shown]);
  const actions: MessageActions = { ws, base, me: me.id, onChanged: () => undefined };
  const dm = opening.kind === "dm" || opening.kind === "group_dm";
  const label = opening.name ? (dm ? opening.name : `#${opening.name}`) : "the conversation";
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section aria-label={opening.name ? (dm ? `Conversation with ${opening.name}` : `#${opening.name}`) : "Opening conversation"} aria-busy="true" className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-3">
        <header className="flex min-h-12 shrink-0 items-center gap-2 px-1">
          <Link prefetch={false} href={base} aria-label="Back to conversations" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle [@container(min-width:46rem)]:hidden"><Icon name="arrow-left" size={18} /></Link>
          <span className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 px-2 py-1 lg:min-h-10">
            <Icon name={dm ? "users" : opening.kind === "private" ? "lock" : "hash"} size={16} className="shrink-0 text-faint" />
            <h1 className="truncate font-display text-xl font-medium text-fg">{opening.name || "Opening…"}</h1>
          </span>
        </header>
        <OpeningLog cached={shown.length > 0}>
          {shown.length ? (
            <>
              <div aria-hidden className="mt-auto" />
              {shown.map((m, i) => <MessageItem key={m.id} m={m} compact={!!shown[i - 1] && shown[i - 1]!.author.id === m.author.id && m.kind !== "system" && new Date(m.createdAt).getTime() - new Date(shown[i - 1]!.createdAt).getTime() < 5 * 60_000} actions={actions} />)}
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-muted">
              <span className="flex items-center gap-2"><Spinner /> Opening {label}…</span>
              {slow ? <span>This is taking longer than usual. <a href={opening.url || base} className="font-medium text-accent hover:underline">Reload</a></span> : null}
            </div>
          )}
          {sent.map((m) => <MessageItem key={m.id} m={m} compact={false} actions={actions} />)}
          <PendingList items={unconfirmed(outgoing, [...shown, ...sent])} me={me.id} />
        </OpeningLog>
        <div className="shrink-0">
          <p className="h-5 truncate px-3 text-2xs text-muted" aria-live="polite">{shown.length && slow ? <>Still updating. <a href={opening.url || base} className="font-medium text-accent hover:underline">Reload</a></> : ""}</p>
          <Composer key={opening.id} ws={ws} channelId={opening.id} people={people} placeholder={opening.name ? `Message ${label}` : "Message"} me={me} where={label} opening autoFocus />
        </div>
      </section>
    </div>
  );
}

/** The stand-in's message list; with cached messages it starts scrolled to the newest, like the live view. */
function OpeningLog({ cached, children }: { cached: boolean; children: React.ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (cached && el.current) el.current.scrollTop = el.current.scrollHeight;
  });
  return <div ref={el} role="log" className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-lg bg-surface px-1.5 py-2 shadow-card">{children}</div>;
}

/** Rendered on "Conversation not found": whatever was opening has landed here. */
export function OpenedHere({ id }: { id: string }) {
  useOpened(id);
  return null;
}

function ThreadPending({ channelId, rootId, me, replies }: { channelId: string; rootId: string; me: string; replies: MessageView[] }) {
  return <PendingList items={unconfirmed(useOutgoing(channelId, rootId), replies)} me={me} />;
}

/** Day separator; shared with the chat panel. */
export function DayDivider({ at }: { at: string }) {
  return <div className="flex items-center gap-3 px-2 py-2" role="separator" aria-label={dayLabel(at)}><span className="h-px flex-1 bg-border" /><span className="text-2xs font-semibold text-faint">{dayLabel(at)}</span><span className="h-px flex-1 bg-border" /></div>;
}

/** Start-of-conversation block; shared with the chat panel. */
export function Intro({ channel }: { channel: MessagePage["channel"] }) {
  const dm = channel.kind === "dm" || channel.kind === "group_dm";
  return (
    <div className="px-3 pb-4 pt-6">
      <h2 className="font-display text-xl font-medium text-fg">{dm ? channel.name : `Welcome to #${channel.name}`}</h2>
      <p className="mt-1 text-sm text-muted">
        {dm
          ? channel.people?.some((p) => p.kind === "agent") ? "Ask a question or describe what you need. The agent replies here; every action it takes is recorded in the activity log." : "This is the start of your conversation."
          : channel.description || (channel.isDefault ? "Everyone on the team is here. Use it for announcements and anything company-wide." : "This is the start of the channel.")}
      </p>
    </div>
  );
}
