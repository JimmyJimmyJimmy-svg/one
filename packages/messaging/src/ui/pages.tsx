/** Server-rendered pages of the chat app. Client components handle live updates. */
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ModulePageProps } from "@one/contract";
import { Avatar, Badge, EmptyState, Icon, Input, cn } from "@one/ui";
import * as s from "../server/service";
import type { MessageView, PersonView } from "../lib/views";
import { Sidebar } from "./Sidebar";
import { Conversation, OpenedHere } from "./Conversation";
import { JoinButton, NewChannelForm } from "./Forms";
import { bodyHtml, fullTime, markTerms } from "./format";
import { ChatRealtime } from "./realtime";
import { PanePreview } from "./PanePreview";

const isId = (x: string | undefined): x is string => !!x && /^[0-9a-f-]{36}$/i.test(x);
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Full-height frame inside the shell's padded main area. The negative margins cancel the shell's main padding
 * (AppShell: px-3 pt-3 pb-10, @sm/main px-6 pt-7, @lg/main px-12 pt-10 pb-16), so chat fills the page; the cards
 * inside keep their own gutters. Layout inside follows this frame's width (its own container), not the window.
 */
function Frame({ ws, children }: { ws: string; children: React.ReactNode }) {
  return <ChatRealtime ws={ws}><div data-chat-frame className="-mx-3 -mb-10 -mt-3 flex h-[calc(100dvh-3.5rem)] min-h-0 [container-type:inline-size] @sm/main:-mx-6 @sm/main:-mt-7 @lg/main:-mx-12 @lg/main:-mb-16 @lg/main:-mt-10 lg:h-dvh">{children}</div></ChatRealtime>;
}

/** The conversation list beside a conversation (wide frames only). */
const LIST_BESIDE = "hidden w-56 shrink-0 [@container(min-width:46rem)]:flex [@container(min-width:46rem)]:mr-0 [@container(min-width:64rem)]:w-64";
/** The list when it is the whole page on narrow frames (phone chat home), beside a conversation on wide ones. */
const LIST_HOME = "shrink-0 [@container(min-width:46rem)]:mr-0 [@container(min-width:46rem)]:w-56 [@container(min-width:64rem)]:w-64";

async function mentionable(ctx: ModulePageProps["ctx"]): Promise<PersonView[]> {
  const people = await s.People.load(ctx);
  const agents = new Set(s.chatAgents(people));
  return people.all().filter((m) => m.principal.kind === "user" || agents.has(m.principal.id)).map((m) => people.get(m.principal.id));
}

export async function ChatPage({ ctx, path, searchParams }: ModulePageProps) {
  ctx.requirePermission(s.P.use);
  const ws = ctx.workspace.slug;
  const base = ctx.href();
  const [section, id, sub, subId] = path;

  // /dm/<principalId> opens (or creates) a direct conversation.
  if (section === "dm" && isId(id)) {
    const r = await s.openDm(ctx, [id]);
    redirect(`${base}/c/${r.id}`);
  }

  const me = ctx.principal.id;

  // Dev/staging only: the chat panel outside the shell slot, for tests and timing until the shell mounts it.
  // Same rule as core's config.devTools() (never in production).
  if (section === "pane-preview" && process.env.ONE_DEV_TOOLS === "true" && process.env.ONE_NOINDEX !== "false") return <PanePreview ws={ws} me={me} fullHref={base} />;

  if (section === "c" && isId(id)) {
    // Sidebar, conversation and member list load at the same time (each is database round trips; in a row they
    // were most of the wait when opening a conversation).
    const [sidebar, page, people] = await s.timed("page.c all", Promise.all([
      s.timed("page.c sidebar", s.sidebar(ctx)),
      s.timed("page.c messages", s.messagesPage(ctx, id, { aroundId: isId(one(searchParams.m)) ? one(searchParams.m) : undefined })).catch((e: unknown) => {
        if (e instanceof s.ChatError && e.status === 404) return null;
        throw e;
      }),
      s.timed("page.c people", mentionable(ctx)),
    ]));
    if (!page) {
      return (
        <Frame ws={ws}>
          <Sidebar ws={ws} base={base} initial={sidebar} currentId={null} className={LIST_BESIDE} />
          <div className="flex flex-1 items-center justify-center p-3"><EmptyState icon="messages-square" title="Conversation not found" description="It may be private, or it was removed." /></div>
          <OpenedHere id={id} />
        </Frame>
      );
    }
    const panel = sub === "t" && isId(subId) ? ({ kind: "thread", rootId: subId } as const) : sub === "info" ? ({ kind: "details" } as const) : null;
    return (
      <Frame ws={ws}>
        <Sidebar ws={ws} base={base} initial={sidebar} currentId={id} className={LIST_BESIDE} />
        <Conversation key={id} ws={ws} base={base} me={me} initial={page} people={people} panel={panel} focusId={isId(one(searchParams.m)) ? one(searchParams.m)! : null} />
      </Frame>
    );
  }

  // Chat home: the list on phones; from md up the list plus #general, so the pane is never empty. The sidebar,
  // #general (found by name) and the member list load together; only if #general is gone does a second load run.
  const home = !section;
  const generalP = home ? s.messagesPage(ctx, "", { slug: "general" }).catch(() => null) : Promise.resolve(null);
  const peopleP = home ? mentionable(ctx) : Promise.resolve([] as PersonView[]);
  generalP.catch(() => undefined); peopleP.catch(() => undefined);
  let sidebar = await s.sidebar(ctx);
  // First visit: make sure the default channels exist (activation normally does this).
  if (!sidebar.channels.length && home) {
    await s.ensureDefaults(ctx);
    sidebar = await s.sidebar(ctx, { fresh: true });
  }
  const content = await subPage(ctx, section, searchParams, base, me);
  if (!content) {
    let page = await generalP;
    if (!page || !sidebar.channels.some((c) => c.id === page!.channel.id)) {
      const first = sidebar.channels.find((c) => c.slug === "general") ?? sidebar.channels[0];
      page = first ? await s.messagesPage(ctx, first.id, {}).catch(() => null) : null;
    }
    const people = await peopleP;
    if (page) {
      return (
        <Frame ws={ws}>
          <Sidebar ws={ws} base={base} initial={sidebar} currentId={null} defaultId={page.channel.id} className={cn("flex flex-1 [@container(min-width:46rem)]:flex-none", LIST_HOME)} />
          <div className="hidden min-h-0 min-w-0 flex-1 [@container(min-width:46rem)]:flex">
            <Conversation key={page.channel.id} ws={ws} base={base} me={me} initial={page} people={people} panel={null} focusId={null} />
          </div>
        </Frame>
      );
    }
  }
  return (
    <Frame ws={ws}>
      <Sidebar ws={ws} base={base} initial={sidebar} currentId={null} className={cn(LIST_HOME, content ? "hidden [@container(min-width:46rem)]:flex" : "flex flex-1 [@container(min-width:46rem)]:flex-none")} />
      <div className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto", content ? "block" : "hidden [@container(min-width:46rem)]:block")}>
        {content ?? <Welcome base={base} name={ctx.workspace.name} canCreate={sidebar.canCreate} general={sidebar.channels.find((c) => c.slug === "general")?.id ?? null} />}
      </div>
    </Frame>
  );
}

function Welcome({ base, name, canCreate, general }: { base: string; name: string; canCreate: boolean; general: string | null }) {
  return (
    <div className="flex h-full items-center justify-center p-3">
      <EmptyState icon="messages-square" title={`${name} chat`} description="Pick a conversation on the left, start a direct message, or create a channel for a team or project."
        action={<div className="flex flex-wrap justify-center gap-2">{general ? <Link prefetch={false} href={`${base}/c/${general}`} className="inline-flex h-10 items-center rounded-full bg-ink px-[18px] text-sm font-semibold text-ink-fg hover:brightness-125 dark:hover:brightness-90 max-lg:h-11">Open #general</Link> : null}{canCreate ? <Link prefetch={false} href={`${base}/new`} className="inline-flex h-10 items-center rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle max-lg:h-11">Create a channel</Link> : null}</div>} />
    </div>
  );
}

function Pane({ title, back, children }: { title: string; back: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl px-3 py-3 @sm/main:px-6 @sm/main:py-7 @lg/main:px-12 @lg/main:py-10">
      <div className="mb-5 flex items-center gap-2">
        <Link prefetch={false} href={back} aria-label="Back to conversations" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle [@container(min-width:46rem)]:hidden"><Icon name="arrow-left" size={18} /></Link>
        <h1 className="font-display text-2xl font-medium text-fg @lg/main:text-3xl">{title}</h1>
      </div>
      {children}
    </div>
  );
}

async function subPage(ctx: ModulePageProps["ctx"], section: string | undefined, searchParams: ModulePageProps["searchParams"], base: string, me: string): Promise<React.ReactNode | null> {
  const ws = ctx.workspace.slug;
  if (section === "new") {
    ctx.requirePermission(s.P.create);
    return <Pane title="Create a channel" back={base}><NewChannelForm ws={ws} base={base} me={me} /></Pane>;
  }
  if (section === "browse") {
    const q = one(searchParams.q) ?? "";
    const list = await s.browse(ctx, q);
    return (
      <Pane title="Browse channels" back={base}>
        <form className="mb-4" action={`${base}/browse`}><Input name="q" defaultValue={q} placeholder="Search channels" aria-label="Search channels" /></form>
        {list.length ? (
          <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
            {list.map((c) => (
              <li key={c.id} className="flex min-h-14 items-center gap-3 px-3 py-3">
                <Icon name="hash" size={16} className="text-faint" />
                <div className="min-w-0 flex-1">
                  <Link prefetch={false} href={`${base}/c/${c.id}`} className="block truncate text-sm font-medium hover:underline">{c.name} {c.archived ? <Badge>Archived</Badge> : null}</Link>
                  <p className="truncate text-sm text-muted">{c.members} {c.members === 1 ? "member" : "members"}{c.topic ? ` · ${c.topic}` : ""}</p>
                </div>
                {!c.archived ? <JoinButton ws={ws} base={base} id={c.id} joined={c.joined} /> : null}
              </li>
            ))}
          </ul>
        ) : <EmptyState icon="hash" title={q ? "No channels match" : "No channels yet"} />}
      </Pane>
    );
  }
  if (section === "mentions") {
    const items = await s.activity(ctx);
    return (
      <Pane title="Mentions and replies" back={base}>
        {items.length ? <ResultList items={items.map((i) => ({ message: i.message, channelName: i.channelName, tag: i.reason === "thread" ? "Reply in your thread" : "Mentioned you" }))} base={base} me={me} />
          : <EmptyState icon="at-sign" title="Nothing yet" description="When someone mentions you or replies in a thread you follow, it shows up here." />}
      </Pane>
    );
  }
  if (section === "search") {
    const q = one(searchParams.q) ?? "";
    const r = q ? await s.searchMessages(ctx, q) : null;
    return (
      <Pane title="Search messages" back={base}>
        <form className="mb-2" action={`${base}/search`}><Input name="q" defaultValue={q} placeholder="Search, e.g. launch from:Ada in:#sales has:file" aria-label="Search messages" autoFocus /></form>
        <details className="mb-4 text-sm text-muted"><summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium text-accent hover:underline lg:min-h-0 [&::-webkit-details-marker]:hidden"><Icon name="chevron-right" size={14} />Search tips</summary><p className="mt-1">Narrow results with <code>from:name</code>, <code>in:#channel</code>, <code>has:file</code>, <code>has:link</code>, or <code>before:</code> / <code>after:</code> a date like 2026-01-31.</p></details>
        {r && r.results.length ? <p className="mb-2 text-sm text-muted" aria-live="polite">{r.results.length === 1 ? "1 result" : `${r.results.length}${r.results.length >= 40 ? "+" : ""} results`}</p> : null}
        {r ? (r.results.length ? <ResultList items={r.results} base={base} me={me} terms={r.query.text} /> : <EmptyState icon="search" title="No messages found" description="Try fewer words or remove a filter." />) : null}
      </Pane>
    );
  }
  return null;
}

function ResultList({ items, base, me, terms = "" }: { items: { message: MessageView; channelName: string; tag?: string }[]; base: string; me: string; terms?: string }) {
  return (
    <ul className="divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
      {items.map(({ message: m, channelName, tag }) => (
        <li key={m.id}>
          <Link prefetch={false} href={m.threadRootId ? `${base}/c/${m.channelId}/t/${m.threadRootId}` : `${base}/c/${m.channelId}?m=${m.id}`} className="flex gap-3 rounded-md px-3 py-3 [@media(hover:hover)]:hover:bg-subtle">
            <Avatar name={m.author.name} src={m.author.avatarUrl} size="sm" agent={m.author.kind === "agent"} />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-2 text-2xs text-faint"><span className="text-sm font-semibold text-fg">{m.author.name}</span>{channelName && channelName !== m.author.name ? <span>{channelName}</span> : null}<span>{fullTime(m.createdAt)}</span>{tag ? <Badge tone="accent">{tag}</Badge> : null}</span>
              <span className="line-clamp-3 block text-sm text-fg [&_p]:my-0" dangerouslySetInnerHTML={{ __html: markTerms(bodyHtml(m.body || (m.attachments.length ? "Shared a file" : "Shared a card"), m.mentionNames, me), terms) }} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export async function HomeWidget({ ctx }: ModulePageProps) {
  if (!ctx.can(s.P.use)) return null;
  const side = await s.sidebar(ctx);
  const unread = side.channels.filter((c) => c.unread > 0 && !c.muted);
  const mentions = side.channels.reduce((a, c) => a + (c.muted ? 0 : c.mentions), 0);
  return (
    <div className="space-y-2 text-sm">
      <p className="text-muted">{mentions ? `${mentions} unread ${mentions === 1 ? "mention" : "mentions"}` : unread.length ? `${unread.length} ${unread.length === 1 ? "conversation" : "conversations"} with new messages` : "You're all caught up."}</p>
      <ul className="space-y-1">
        {unread.slice(0, 4).map((c) => (
          <li key={c.id}><Link prefetch={false} href={ctx.href("c", c.id)} className="flex items-center gap-2 hover:underline"><Icon name={c.kind === "dm" || c.kind === "group_dm" ? "users" : "hash"} size={14} className="text-faint" /><span className="truncate font-medium">{c.name}</span>{c.mentions ? <Badge tone="danger">{c.mentions}</Badge> : null}</Link></li>
        ))}
      </ul>
    </div>
  );
}
