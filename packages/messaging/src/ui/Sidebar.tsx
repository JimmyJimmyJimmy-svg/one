"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { moduleFetch } from "@one/core/client";
import { useChatSignals } from "./realtime";
import { Avatar, Icon, cn } from "@one/ui";
import type { SidebarChannel, SidebarView } from "../lib/views";
import { DmPicker } from "./DmPicker";
import { useOpening } from "./switching";
import { forgetExcept, usePrefetch } from "./cache";

/** Chat sidebar: starred, channels, direct messages; unread bold, mention badges; live. */
export function Sidebar({ ws, base, initial, currentId, defaultId = null, className }: { ws: string; base: string; initial: SidebarView; currentId: string | null; /** Shown beside the list from md up (chat home): highlighted only there. */ defaultId?: string | null; className?: string }) {
  const [view, setView] = useState(initial);
  const [dmOpen, setDmOpen] = useState(false);
  // A conversation being opened is highlighted at once (its page may take a moment on a slow connection).
  const { opening } = useOpening(currentId ?? defaultId);
  if (opening) {
    currentId = opening.id;
    defaultId = null;
  }
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Debounced: a burst of signals (new message + read marker) costs one refetch.
  const refresh = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      moduleFetch<SidebarView>(ws, "messaging", "sidebar").then(setView).catch(() => undefined);
    }, 400);
  }, [ws]);
  useEffect(() => setView(initial), [initial]);
  // Likely next conversations (unread first, then most recent) load in the background, one at a time, so
  // switching to them shows their messages at once.
  const likely = useMemo(() => {
    const open = view.channels.filter((c) => !c.archived && c.id !== currentId);
    return [...open.filter((c) => c.unread > 0 && !c.muted), ...open.filter((c) => !(c.unread > 0 && !c.muted))].map((c) => c.id);
  }, [view, currentId]);
  // Only while this list is on screen (on phones it is hidden behind an open conversation).
  const navRef = useRef<HTMLElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const check = () => setOnScreen(!!navRef.current && navRef.current.offsetParent !== null);
    check();
    // Visibility follows the page width, which changes without a window resize (the shell's side panel opening or
    // closing, the shell sidebar collapsing): watch the element and its frame.
    const el = navRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", check);
      return () => window.removeEventListener("resize", check);
    }
    const ro = new ResizeObserver(check);
    ro.observe(el);
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, []);
  usePrefetch(ws, view.me.id, opening ? [] : likely, 5, onScreen);
  // Conversations that left the list (left, removed, archived) are not shown from the cache again.
  useEffect(() => forgetExcept(ws, view.me.id, new Set([...view.channels.map((c) => c.id), ...(currentId ? [currentId] : [])])), [ws, view, currentId]);
  const topics = useMemo(() => [`messaging:me:${view.me.id}`, ...view.channels.filter((c) => !c.archived).slice(0, 48).map((c) => `messaging:channel:${c.id}`)], [view]);
  useChatSignals(topics, (m) => {
    const d = m.data as { t?: string };
    // Edits/reactions don't change unread counts.
    if (m.channel.startsWith("messaging:channel:") && d.t === "update") return;
    refresh();
  });
  // Presence heartbeat while the tab is visible.
  useEffect(() => {
    const beat = () => {
      if (document.visibilityState === "visible") void moduleFetch(ws, "messaging", "presence/heartbeat", { method: "POST", body: "{}" }).catch(() => undefined);
    };
    beat();
    const t = setInterval(beat, 60_000);
    document.addEventListener("visibilitychange", beat);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", beat);
    };
  }, [ws]);
  // Tab title badge
  useEffect(() => {
    const n = view.channels.reduce((a, c) => a + (c.muted ? 0 : c.mentions), 0);
    const t = document.title.replace(/^\(\d+\)\s/, "");
    document.title = n ? `(${n}) ${t}` : t;
  }, [view]);

  const [q, setQ] = useState("");
  const row = (c: SidebarChannel) => <Row key={c.id} c={c} base={base} current={c.id === currentId} shown={c.id === defaultId} />;
  const matches = q.trim() ? view.channels.filter((c) => c.name.toLowerCase().includes(q.trim().toLowerCase().replace(/^#/, ""))) : null;

  return (
    <nav ref={navRef} aria-label="Conversations" className={cn("m-3 flex min-h-0 flex-col overflow-y-auto rounded-lg bg-surface py-3 shadow-card", className)}>
      <div className="mb-2 px-3">
        <label className="relative block">
          <span className="sr-only">Jump to a conversation</span>
          <Icon name="search" size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Jump to…"
            onKeyDown={(e) => {
              if (e.key === "Escape") setQ("");
              if (e.key === "Enter" && matches?.[0]) { e.preventDefault(); (document.querySelector(`nav[aria-label="Conversations"] a[data-chat-id="${matches[0].id}"]`) as HTMLAnchorElement | null)?.click(); setQ(""); }
            }}
            className="h-11 w-full rounded-full border border-control bg-surface pl-9 pr-3 text-sm placeholder:text-faint focus-visible:border-accent lg:h-9" />
        </label>
      </div>
      {matches ? (
        <Section title="Results" count={matches.length}>
          {matches.map(row)}
          {!matches.length ? <li className="px-2 py-2 text-sm text-muted">No conversation matches.</li> : null}
        </Section>
      ) : (
        <ConversationSections
          channels={view.channels} currentId={currentId ?? defaultId} row={row} onNewDm={() => setDmOpen(true)}
          channelsAction={view.canCreate ? <Link prefetch={false} href={`${base}/new`} aria-label="Create a channel" title="Create a channel" className="-mr-2 flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg lg:mr-0 lg:h-8 lg:w-8"><Icon name="plus" size={15} /></Link> : null}
          channelsFooter={view.canBrowse ? (
            <li><Link prefetch={false} href={`${base}/browse`} className="flex h-11 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px] lg:h-9">
              <Icon name="search" size={15} /> Browse channels
            </Link></li>
          ) : null}
        />
      )}
      <DmPicker ws={ws} base={base} open={dmOpen} onClose={() => setDmOpen(false)} meId={view.me.id} />
    </nav>
  );
}

const DM_LIMIT = 8;

/**
 * The sectioned conversation list (Starred, Channels, Direct messages, Agents): collapsible with counts, DMs beyond
 * the most recent few behind "Show more". One component for the full chat sidebar and the chat panel, so the two
 * cannot drift apart (checker 7: the panel had plain labels). `row` renders a conversation (link or button).
 */
export function ConversationSections({ channels, currentId, row, onNewDm, channelsAction, channelsFooter, size = "page" }: {
  channels: SidebarChannel[]; currentId: string | null; row: (c: SidebarChannel) => React.ReactNode; onNewDm?: () => void;
  channelsAction?: React.ReactNode; channelsFooter?: React.ReactNode; size?: "page" | "pane";
}) {
  const sections = useMemo(() => groupSidebar(channels), [channels]);
  const [collapsed, toggle] = useCollapsed();
  const [moreDms, setMoreDms] = useState(false);
  const dmShown = visibleDms(sections.dms, moreDms, currentId);
  const dmHidden = sections.dms.length - dmShown.length;
  const tall = "lg:h-9";
  return (
    <>
      {sections.starred.length ? <Section title="Starred" id="starred" collapsed={collapsed.has("starred")} onToggle={toggle} count={sections.starred.length} unread={unreadIn(sections.starred)}>{sections.starred.map(row)}</Section> : null}
      <Section title="Channels" id="channels" collapsed={collapsed.has("channels")} onToggle={toggle} count={sections.channels.length} unread={unreadIn(sections.channels)} action={channelsAction}>
        {sections.channels.map(row)}
        {channelsFooter}
      </Section>
      <Section
        title="Direct messages" id="dms" collapsed={collapsed.has("dms")} onToggle={toggle} count={sections.dms.length} unread={unreadIn(sections.dms)}
        action={onNewDm ? <button type="button" onClick={onNewDm} aria-label="New message" title="New message" className="-mr-2 flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg lg:mr-0 lg:h-8 lg:w-8"><Icon name="plus" size={15} /></button> : null}
      >
        {dmShown.map(row)}
        {dmHidden > 0 || (moreDms && sections.dms.length > DM_LIMIT) ? (
          <li><button type="button" onClick={() => setMoreDms((v) => !v)} className={cn("flex h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px]", tall)}>
            <Icon name={moreDms ? "chevron-up" : "chevron-down"} size={14} />{moreDms ? "Show fewer" : `Show ${dmHidden} more`}
          </button></li>
        ) : null}
        {!sections.dms.length && onNewDm ? <li><button type="button" onClick={onNewDm} className="block min-h-11 w-full rounded-md px-2.5 py-3 text-left text-sm text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px] lg:min-h-0 lg:py-2">No direct messages yet. <span className="font-medium text-accent">Message someone</span></button></li> : null}
      </Section>
      {sections.agents.length ? <Section title="Agents" id="agents" collapsed={collapsed.has("agents")} onToggle={toggle} count={sections.agents.length} unread={unreadIn(sections.agents)}>{sections.agents.map(row)}</Section> : null}
    </>
  );
}

/** Direct messages shown before "Show more": the most recent few, plus any unread or open one. */
export function visibleDms(dms: SidebarChannel[], all: boolean, currentId: string | null): SidebarChannel[] {
  return all ? dms : dms.filter((c, i) => i < DM_LIMIT || (c.unread > 0 && !c.muted) || c.id === currentId);
}

/** Start of a conversation row: avatar with presence for a DM, people icon for a group, # or lock for channels. */
export function RowIcon({ c }: { c: SidebarChannel }) {
  if (c.kind === "dm" && c.people?.[0]) {
    return (
      <span className="relative">
        <Avatar name={c.people[0].name} src={c.people[0].avatarUrl} size="xs" agent={c.people[0].kind === "agent"} />
        {c.people[0].kind === "agent" ? null : <span aria-hidden className={cn("absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-surface", c.active ? "bg-success" : "bg-border")} />}
      </span>
    );
  }
  if (c.kind === "dm" || c.kind === "group_dm") return <Icon name="users" size={16} className="shrink-0 text-muted" />;
  return <Icon name={c.kind === "private" ? "lock" : "hash"} size={16} className="shrink-0 text-muted" />;
}

/** End of a conversation row: mention count, or a dot for unread messages (muted conversations stay quiet). */
export function RowEnd({ c }: { c: SidebarChannel }) {
  if (c.mentions > 0) return <span data-count className="min-w-5 rounded-full bg-ink px-1.5 text-center text-2xs font-semibold leading-5 text-ink-fg" aria-label={`${c.mentions} unread mentions`}>{c.mentions > 99 ? "99+" : c.mentions}</span>;
  if (c.unread > 0 && !c.muted) return <span data-unread-dot className="h-2 w-2 shrink-0 rounded-full bg-ink" role="img" aria-label="unread" />;
  return c.muted ? <span title="Muted" className="shrink-0 text-faint"><Icon name="bell-off" size={14} /><span className="sr-only">muted</span></span> : null;
}

/** Sidebar sections: starred first, then channels (A-Z), direct messages (most recent first), agents. */
export function groupSidebar(list: SidebarChannel[]) {
  const isAgentDm = (c: SidebarChannel) => c.kind === "dm" && c.people?.length === 1 && c.people[0]!.kind === "agent";
  const rest = list.filter((c) => !c.starred);
  return {
    starred: list.filter((c) => c.starred),
    channels: rest.filter((c) => c.kind === "public" || c.kind === "private").sort((a, b) => a.name.localeCompare(b.name)),
    dms: rest.filter((c) => (c.kind === "dm" || c.kind === "group_dm") && !isAgentDm(c)),
    agents: rest.filter(isAgentDm),
  };
}
const unreadIn = (l: SidebarChannel[]) => l.filter((c) => c.unread > 0 && !c.muted).length;

const COLLAPSED_KEY = "one.chat.collapsed";
/** Which sections are folded; remembered on this device. */
function useCollapsed(): [Set<string>, (id: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    try { setSet(new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[])); } catch { /* none */ }
  }, []);
  const toggle = useCallback((id: string) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
      return next;
    });
  }, []);
  return [set, toggle];
}

function Section({ title, id, collapsed = false, onToggle, count, unread = 0, action, children }: { title: string; id?: string; collapsed?: boolean; onToggle?: (id: string) => void; count?: number; unread?: number; action?: React.ReactNode; children: React.ReactNode }) {
  const listId = id ? `chat-section-${id}` : undefined;
  return (
    <div className="mb-2 px-2 lg:mb-3">
      <div className="flex min-h-8 items-center justify-between pl-1 lg:mb-0.5">
        {id && onToggle ? (
          <button type="button" onClick={() => onToggle(id)} aria-expanded={!collapsed} aria-controls={listId} className="flex min-h-11 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left hover:bg-subtle focus-visible:outline-offset-[-2px] lg:min-h-8">
            <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={14} className="text-faint" />
            <h3 className="text-2xs font-semibold text-muted">{title}</h3>
            {count ? <span className="text-2xs text-faint">{count}</span> : null}
            {collapsed && unread ? <span className="ml-1 rounded-full bg-ink px-1.5 text-2xs font-semibold leading-4 text-ink-fg">{unread} new</span> : null}
          </button>
        ) : (
          <h3 className="px-1.5 text-2xs font-semibold text-muted">{title}{count !== undefined ? <span className="ml-1 font-normal text-faint">{count}</span> : null}</h3>
        )}
        {action}
      </div>
      {collapsed ? null : <ul id={listId} className="space-y-0.5">{children}</ul>}
    </div>
  );
}

/** Icons, count chip and unread dot inverted on the ink "you are here" row. */
const ON_INK = "[&_svg]:text-ink-fg [&_[data-count]]:bg-ink-fg [&_[data-count]]:text-ink [&_[data-unread-dot]]:bg-ink-fg";
const ON_INK_WIDE = "[@container(min-width:46rem)]:[&_svg]:text-ink-fg [@container(min-width:46rem)]:[&_[data-count]]:bg-ink-fg [@container(min-width:46rem)]:[&_[data-count]]:text-ink [@container(min-width:46rem)]:[&_[data-unread-dot]]:bg-ink-fg";

function Row({ c, base, current, shown = false }: { c: SidebarChannel; base: string; current: boolean; shown?: boolean }) {
  const dm = c.kind === "dm" || c.kind === "group_dm";
  const unread = c.unread > 0 && !c.muted;
  const label = dm ? c.name : c.name;
  return (
    <li>
      <Link
        href={`${base}/c/${c.id}`}
        // W2_FIX_5: chat pages are dynamic; a link prefetch adds no data, and re-visiting a channel through an old
        // prefetch makes Next fetch the page body in a request that a newer click cannot cancel (it lands late and
        // replaces the screen). Without one, every click is a single full navigation that a newer click supersedes.
        prefetch={false}
        data-chat-id={c.id}
        data-chat-name={c.name}
        data-chat-kind={c.kind}
        aria-current={current ? "page" : undefined}
        className={cn(
          "flex h-11 items-center gap-2.5 rounded-md px-2.5 text-sm focus-visible:outline-offset-[-2px] lg:h-9",
          current ? cn("bg-ink font-semibold text-ink-fg", ON_INK) : shown ? "[@container(max-width:45.99rem)]:hover:bg-subtle" : "hover:bg-subtle",
          !current && (c.muted ? "text-faint" : unread ? "font-semibold text-fg" : "text-fg"),
          shown && !current && cn("[@container(min-width:46rem)]:bg-ink [@container(min-width:46rem)]:font-semibold [@container(min-width:46rem)]:text-ink-fg", ON_INK_WIDE),
        )}
      >
        <RowIcon c={c} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <RowEnd c={c} />
      </Link>
    </li>
  );
}
