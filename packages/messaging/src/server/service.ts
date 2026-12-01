/**
 * Messaging domain logic. Every function takes the caller's ModuleContext; tenant isolation comes from ctx.db.tx
 * (workspace-bound, RLS forced) and every query also filters on workspace_id.
 * Mutations: permission check -> ctx.db.tx { write -> audit -> search -> realtime -> event }.
 */
import "../augment";
import { cache } from "react";
import type { EntityRef, EntityResolution, Membership, ModuleContext, Sql } from "@one/contract";
import { PermissionDeniedError } from "@one/contract";
import { MAX_BODY, channelNameError, dmKey, extractUrls, parseMentions, plainText, slugify, snippet, toolLabel } from "../lib/text";
import { APPROVAL_LEAD, approvalKey, approvalTitle, entityRefs, inputRows } from "../lib/approval";
import { DEFAULT_FEEDS, FEED_BY_TYPE, FEEDS } from "../lib/feeds";
import { ALLOWANCE_USED, aiOffRunText, gateReason } from "../lib/failure";
import { AI_COMING_TEXT } from "@one/ui";
import type {
  AgentRunView, AttachmentView, ChannelDetails, ChannelKind, ChannelView, MessagePage, MessageView, PersonView, PostResult,
  ReactionView, SidebarChannel, SidebarView,
} from "../lib/views";

export const P = {
  use: "messaging.chat.use",
  browse: "messaging.channel.browse",
  create: "messaging.channel.create",
  manage: "messaging.channel.manage",
  moderate: "messaging.message.moderate",
  broadcast: "messaging.mention.broadcast",
  feeds: "messaging.feeds.manage",
  agents: "messaging.agent.invoke",
} as const;

export class ChatError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ChatError";
  }
}
const bad = (m: string) => new ChatError(400, m);
const notFound = (m = "Conversation not found.") => new ChatError(404, m);

const ACTIVE_MS = 2 * 60_000;
const MAX_GROUP_DM = 10;
const PAGE = 50;

/* ───────── rows ───────── */

interface ChannelRow {
  id: string; workspace_id: string; kind: ChannelKind; name: string | null; slug: string | null; topic: string; description: string;
  dm_key: string | null; is_default: boolean; created_by: string | null; archived_at: Date | null; last_seq: string; last_message_at: Date | null;
  /** v1.2.1: set on an agent's private "Automations" conversation (one per agent; one thread per delivery). */
  automation_agent_id?: string | null;
}
interface MemberRow { channel_id: string; principal_id: string; role: "owner" | "member"; last_read_seq: string; notify: "all" | "mentions" | "none"; muted: boolean; starred: boolean }
interface MessageRow {
  id: string; channel_id: string; seq: string; thread_root_id: string | null; also_in_channel: boolean; author_id: string; kind: "user" | "system" | "card";
  body: string; mentions: string[]; mention_flags: string[]; card: (EntityRef & { verb?: string }) | null; unfurls: { url: string; title: string | null; description: string | null; siteName: string | null }[] | null;
  reply_count: number; last_reply_at: Date | null; reply_participants: string[]; edited_at: Date | null; deleted_at: Date | null; created_at: Date;
  client_key: string | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/* ───────── per-request memo ───────── */

/**
 * One Map per server render (React cache scope): the shell's nav badge, the home widget and the chat page all read
 * the same member list and sidebar, and each read costs database round trips (~0.1 s each on staging). Outside a
 * render (API routes, jobs) cache() does not memoize, so every call gets a fresh Map and nothing is shared.
 */
const requestMemo = cache(() => new Map<string, Promise<unknown>>());
function memo<T>(key: string, load: () => Promise<T>): Promise<T> {
  const m = requestMemo();
  let p = m.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load();
    m.set(key, p);
    p.catch(() => m.delete(key));
  }
  return p;
}

/** With ONE_TIMING set, logs how long a step took (staging is ~0.1 s per database round trip). */
export async function timed<T>(label: string, p: Promise<T>): Promise<T> {
  if (!process.env.ONE_TIMING) return p;
  const t0 = Date.now();
  try { return await p; } finally { console.log(`[timing] messaging ${label} ${Date.now() - t0}ms`); }
}

/* ───────── people ───────── */

export class People {
  private map = new Map<string, Membership>();
  constructor(list: Membership[]) {
    for (const m of list) this.map.set(m.principal.id, m);
  }
  static async load(ctx: ModuleContext) {
    return new People(await memo(`members:${ctx.workspace.id}:${ctx.principal.id}`, () => ctx.members()));
  }
  has(id: string) {
    return this.map.has(id);
  }
  get(id: string): PersonView {
    const m = this.map.get(id);
    if (!m) return { id, name: "Former member", kind: "user", avatarUrl: null };
    const p = m.principal as Membership["principal"] & { description?: string };
    return { id, name: p.name, kind: p.kind, avatarUrl: p.avatarUrl, ...(p.kind === "agent" && p.description ? { description: p.description } : {}), ...(isSystemAgent(m) ? { system: true as const } : {}) };
  }
  name(id: string) {
    return this.map.get(id)?.principal.name;
  }
  /** v1.2.1: paused on the AI team page (starts no work). */
  paused(id: string) {
    return !!this.map.get(id)?.principal.paused;
  }
  all() {
    return [...this.map.values()];
  }
  users() {
    return this.all().filter((m) => m.principal.kind === "user").map((m) => m.principal.id);
  }
}

/** The workspace's Automations agent is a system principal; it is never offered as a chat agent. */
function isSystemAgent(m: Membership | undefined) {
  return !!m && m.principal.kind === "agent" && (!!m.principal.system || m.principal.name === "Automations");
}
export const AGENTS_MANAGE = "core.agents.manage" as const;
export function chatAgents(people: People) {
  return people.all().filter((m) => m.principal.kind === "agent" && !isSystemAgent(m)).map((m) => m.principal.id);
}

/* ───────── access ───────── */

async function channelRow(sql: Sql, ctx: ModuleContext, id: string): Promise<ChannelRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [c] = await sql<ChannelRow>`select * from one_messaging.channels where workspace_id = ${ctx.workspace.id} and id = ${id}`;
  return c ?? null;
}
async function membership(sql: Sql, ctx: ModuleContext, channelId: string, principalId = ctx.principal.id): Promise<MemberRow | null> {
  const [m] = await sql<MemberRow>`select * from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${channelId} and principal_id = ${principalId}`;
  return m ?? null;
}
function canReadRow(ctx: ModuleContext, c: ChannelRow, m: MemberRow | null) {
  if (!ctx.can(P.use)) return false;
  if (m) return true;
  // An agent's Automations conversation: also open to people who manage AI agents (linked from the AI team page).
  if (c.automation_agent_id) return ctx.can(AGENTS_MANAGE);
  return c.kind === "public" && ctx.can(P.browse);
}
function canManageRow(ctx: ModuleContext, c: ChannelRow, m: MemberRow | null) {
  if (c.kind === "dm" || c.kind === "group_dm" || c.automation_agent_id) return false;
  return ctx.can(P.manage) || m?.role === "owner";
}

/** Load a channel the caller may read, or throw 404 (never reveal private channels). */
async function readable(sql: Sql, ctx: ModuleContext, id: string) {
  ctx.requirePermission(P.use);
  const c = await channelRow(sql, ctx, id);
  if (!c) throw notFound();
  const m = await membership(sql, ctx, c.id);
  if (!canReadRow(ctx, c, m)) throw notFound();
  return { c, m };
}

/**
 * A thread's conversation, or 404. In an agent's Automations conversation, the person an automation message was sent
 * for (its requester) may also read that one thread (to see and approve what the agent does), nothing else there.
 */
async function readableThread(sql: Sql, ctx: ModuleContext, root: MessageRow) {
  ctx.requirePermission(P.use);
  const c = await channelRow(sql, ctx, root.channel_id);
  if (!c) throw notFound();
  const m = await membership(sql, ctx, c.id);
  if (canReadRow(ctx, c, m)) return { c, m };
  if (c.automation_agent_id) {
    const [r] = await sql`select 1 from one_messaging.agent_runs where workspace_id = ${ctx.workspace.id} and thread_root_id = ${root.id} and kind = 'automation' and requested_by = ${ctx.principal.id} limit 1`;
    if (r) return { c, m };
  }
  throw notFound();
}

export async function canReadChannel(ctx: ModuleContext, id: string): Promise<boolean> {
  if (!ctx.can(P.use)) return false;
  return ctx.db.tx(async (sql) => {
    const c = await channelRow(sql, ctx, id);
    if (!c) return false;
    return canReadRow(ctx, c, await membership(sql, ctx, c.id));
  });
}

function channelTitle(c: ChannelRow, people: People, me: string): string {
  if (c.automation_agent_id) return `Automations · ${people.name(c.automation_agent_id) ?? "Former agent"}`;
  if (c.kind === "public" || c.kind === "private") return c.name ?? c.slug ?? "channel";
  const others = (c.dm_key ?? "").split(",").filter((id) => id && id !== me);
  if (!others.length) return `${people.name(me) ?? "You"} (you)`;
  return others.map((id) => people.name(id) ?? "Former member").join(", ");
}
function dmPeople(c: ChannelRow, people: People, me: string): PersonView[] {
  return (c.dm_key ?? "").split(",").filter((id) => id && id !== me).map((id) => people.get(id));
}

async function presenceMap(sql: Sql, ctx: ModuleContext, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await sql<{ principal_id: string }>`select principal_id from one_messaging.presence
    where workspace_id = ${ctx.workspace.id} and principal_id = any(${ids}::uuid[]) and last_active_at > now() - ${`${ACTIVE_MS / 1000} seconds`}::interval`;
  return new Set(rows.map((r) => r.principal_id));
}

async function channelView(sql: Sql, ctx: ModuleContext, c: ChannelRow, m: MemberRow | null, people: People): Promise<ChannelView> {
  const [{ n } = { n: 0 }] = await sql<{ n: number }>`select count(*)::int as n from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}`;
  return channelViewOf(ctx, c, m, people, n);
}
function channelViewOf(ctx: ModuleContext, c: ChannelRow, m: MemberRow | null, people: People, n: number): ChannelView {
  const dm = c.kind === "dm" || c.kind === "group_dm";
  return {
    id: c.id, kind: c.kind, name: channelTitle(c, people, ctx.principal.id), slug: c.slug, topic: c.topic, description: c.description,
    isDefault: c.is_default, archived: !!c.archived_at, memberCount: n, isMember: !!m,
    ...(dm ? { people: dmPeople(c, people, ctx.principal.id) } : {}),
    prefs: m ? { notify: m.notify, muted: m.muted, starred: m.starred } : null,
    lastReadSeq: m ? Number(m.last_read_seq) : Number(c.last_seq),
    canPost: !c.archived_at && (!!m || (c.kind === "public" && ctx.can(P.browse))),
    canManage: canManageRow(ctx, c, m),
    canPin: !!m && !c.archived_at,
  };
}

/* ───────── message views ───────── */

/**
 * Who may answer an agent's confirmation: the person it ran for; when nobody is answerable (an automation with no
 * requester), a person who manages AI agents and can read the conversation (never automatic).
 */
export function canApprove(ctx: ModuleContext, requestedBy: string | null) {
  if (requestedBy) return requestedBy === ctx.principal.id;
  return ctx.principal.kind === "user" && ctx.can(AGENTS_MANAGE);
}

type ReactionRow = { message_id: string; emoji: string; principal_id: string };
type AttachmentRow = { id: string; message_id: string; file_id: string; name: string; content_type: string; size_bytes: string };
type PendingRow = { tool: string; description: string; note?: string; input: unknown };
type RunRow = { id: string; trigger_message_id: string; agent_id: string; requested_by: string | null; status: AgentRunView["status"]; steps: { tool: string; ok: boolean; summary: string }[]; pending_tool: PendingRow | null; error: string | null; reply_message_id: string | null; privately?: boolean };

/**
 * the approval card for a person who may approve: the exact tool, every input value (record ids shown
 * with the record's name as this person sees it) and a key binding the approval to that input. Everyone else sees
 * only that a change waits (the input can hold what only the requester may see).
 */
async function pendingViews(ctx: ModuleContext, runs: RunRow[]): Promise<Map<string, NonNullable<AgentRunView["pending"]>>> {
  const out = new Map<string, NonNullable<AgentRunView["pending"]>>();
  await Promise.all(runs.map(async (x) => {
    const p = x.pending_tool;
    if (!p) return;
    const base = { tool: toolLabel(p.tool), description: APPROVAL_LEAD };
    if (x.status !== "awaiting_confirmation" || !canApprove(ctx, x.requested_by)) { out.set(x.id, base); return; }
    const names: Record<string, string> = {};
    await Promise.all(entityRefs(p.tool, p.input).map(async (r) => {
      const res = await resolveCard(ctx, { module: r.module as EntityRef["module"], entity: r.entity, id: r.id });
      if (res.found) names[r.path] = res.card.title;
    }));
    out.set(x.id, { ...base, toolId: p.tool, title: approvalTitle(p.tool), rows: inputRows(p.input, names), ...(p.note ? { note: p.note } : {}), key: await approvalKey(p.tool, p.input) });
  }));
  return out;
}
/** What hydrate would otherwise look up, already loaded with the messages (messagesPage: one statement). */
type Extras = { reactions: ReactionRow[]; attachments: AttachmentRow[]; pins: { message_id: string }[]; runs: RunRow[] };

/** Cards from other apps on these messages, resolved through their modules (inside the caller's transaction, if any). */
async function resolveCards(ctx: ModuleContext, rows: MessageRow[]): Promise<Map<string, EntityResolution>> {
  const cards = new Map<string, EntityResolution>();
  await Promise.all(rows.filter((r) => r.card && !r.deleted_at).map(async (r) => {
    cards.set(r.id, await resolveCard(ctx, r.card!));
  }));
  return cards;
}

async function hydrate(sql: Sql, ctx: ModuleContext, rows: MessageRow[], people: People, opts: { resolveCards?: boolean; fresh?: { attachments: boolean; runs: boolean }; extras?: Extras; cards?: Map<string, EntityResolution> } = {}): Promise<MessageView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const ws = ctx.workspace.id;
  const ex = opts.extras;
  // fresh: a message created in this transaction has no reactions or pins yet, and files / agent runs only if it
  // was given some (each skipped query is a round trip saved on every send).
  const fresh = opts.fresh;
  const none = <T,>() => Promise.resolve([] as T[]);
  const [reactions, attachments, pins, runs] = ex ? [ex.reactions, ex.attachments, ex.pins, ex.runs] : await Promise.all([
    fresh ? none<{ message_id: string; emoji: string; principal_id: string }>() : sql<{ message_id: string; emoji: string; principal_id: string }>`select message_id, emoji, principal_id from one_messaging.reactions where workspace_id = ${ws} and message_id = any(${ids}::uuid[]) order by created_at`,
    fresh && !fresh.attachments ? none<{ id: string; message_id: string; file_id: string; name: string; content_type: string; size_bytes: string }>() : sql<{ id: string; message_id: string; file_id: string; name: string; content_type: string; size_bytes: string }>`select id, message_id, file_id, name, content_type, size_bytes from one_messaging.attachments where workspace_id = ${ws} and message_id = any(${ids}::uuid[]) order by created_at`,
    fresh ? none<{ message_id: string }>() : sql<{ message_id: string }>`select message_id from one_messaging.pins where workspace_id = ${ws} and message_id = any(${ids}::uuid[])`,
    fresh && !fresh.runs ? none<{ id: string; trigger_message_id: string; agent_id: string; requested_by: string | null; status: AgentRunView["status"]; steps: { tool: string; ok: boolean; summary: string }[]; pending_tool: PendingRow | null; error: string | null; reply_message_id: string | null; privately?: boolean }>() : sql<{ id: string; trigger_message_id: string; agent_id: string; requested_by: string | null; status: AgentRunView["status"]; steps: { tool: string; ok: boolean; summary: string }[]; pending_tool: PendingRow | null; error: string | null; reply_message_id: string | null; privately?: boolean }>`
      select g.id, g.trigger_message_id, g.agent_id, g.requested_by, g.status, g.steps, g.pending_tool, g.error, g.reply_message_id,
        exists(select 1 from one_messaging.messages rm where rm.workspace_id = ${ws} and rm.id = g.reply_message_id and rm.channel_id <> g.channel_id) as privately
      from one_messaging.agent_runs g where g.workspace_id = ${ws} and g.trigger_message_id = any(${ids}::uuid[]) order by g.created_at`,
  ]);
  const pinned = new Set(pins.map((p) => p.message_id));
  const pend = await pendingViews(ctx, runs as RunRow[]);
  const cards = opts.cards ?? (opts.resolveCards !== false ? await resolveCards(ctx, rows) : new Map<string, EntityResolution>());
  const me = ctx.principal.id;
  return rows.map((r) => {
    const rx = new Map<string, ReactionView>();
    for (const x of reactions.filter((x) => x.message_id === r.id)) {
      const v = rx.get(x.emoji) ?? { emoji: x.emoji, count: 0, mine: false, names: [] };
      v.count++;
      if (x.principal_id === me) v.mine = true;
      if (v.names.length < 10) v.names.push(people.name(x.principal_id) ?? "Former member");
      rx.set(x.emoji, v);
    }
    const mentionNames: Record<string, string> = {};
    for (const id of r.mentions) mentionNames[id] = people.name(id) ?? "someone";
    const deleted = !!r.deleted_at;
    const card = r.card && !deleted ? { ...(cards.get(r.id) ?? { found: false as const, reason: "not_found" as const }), ...(r.card.verb ? { verb: r.card.verb } : {}) } : null;
    return {
      id: r.id, channelId: r.channel_id, seq: Number(r.seq), threadRootId: r.thread_root_id, alsoInChannel: r.also_in_channel,
      author: people.get(r.author_id), kind: r.kind, body: deleted ? "" : r.body, mentionNames, card,
      unfurls: deleted ? [] : (r.unfurls ?? []),
      reactions: deleted ? [] : [...rx.values()],
      attachments: deleted ? [] : attachments.filter((a) => a.message_id === r.id).map((a): AttachmentView => ({ id: a.id, name: a.name, contentType: a.content_type, size: Number(a.size_bytes), url: attachmentUrl(ctx, a.id) })),
      replyCount: r.reply_count, lastReplyAt: iso(r.last_reply_at), replyParticipants: r.reply_participants.slice(0, 5).map((id) => people.get(id)),
      pinned: pinned.has(r.id), editedAt: iso(r.edited_at), deletedAt: iso(r.deleted_at), createdAt: iso(r.created_at)!,
      agentRuns: runs.filter((x) => x.trigger_message_id === r.id).map((x) => ({
        // step details (record names) only for the person whose access the tools used.
        id: x.id, agent: people.get(x.agent_id), status: x.status, steps: (x.steps ?? []).map((st) => (canApprove(ctx, x.requested_by) ? st : { ...st, summary: "" })), pending: pend.get(x.id) ?? null,
        ...(x.privately ? { answeredPrivately: true, ...(x.requested_by && x.requested_by !== me ? { requesterName: people.name(x.requested_by) ?? "the person who asked" } : {}) } : {}),
        error: x.error, replyId: x.reply_message_id, canConfirm: x.status === "awaiting_confirmation" && canApprove(ctx, x.requested_by),
        ...(x.requested_by ? {} : { noRequester: true }),
      })),
      canEdit: !deleted && r.kind === "user" && r.author_id === me,
      ...(r.client_key && r.author_id === me ? { clientKey: r.client_key } : {}),
      canDelete: !deleted && r.kind !== "system" && (r.author_id === me || ctx.can(P.moderate)),
    };
  });
}

async function resolveCard(ctx: ModuleContext, ref: EntityRef): Promise<EntityResolution> {
  try {
    if (!ctx.modules.isActive(ref.module)) return { found: false, reason: "module_off" };
    return await ctx.modules.resolveEntity({ module: ref.module, entity: ref.entity, id: ref.id });
  } catch (e) {
    if (e instanceof PermissionDeniedError) return { found: false, reason: "no_access" };
    return { found: false, reason: "not_found" };
  }
}

const MSG_COLS = "id, channel_id, seq, thread_root_id, also_in_channel, author_id, kind, body, mentions, mention_flags, card, unfurls, reply_count, last_reply_at, reply_participants, edited_at, deleted_at, created_at, client_key";

/* ───────── sidebar ───────── */

/** The caller's sidebar, shared by everything in one server render (nav badge, home widget, chat page). */
export function sidebar(ctx: ModuleContext, opts: { fresh?: boolean } = {}): Promise<SidebarView> {
  const key = `sidebar:${ctx.workspace.id}:${ctx.principal.id}`;
  if (!opts.fresh) return memo(key, () => loadSidebar(ctx));
  // A fresh load (e.g. after the first-visit defaults) also replaces the shared copy for the rest of the render.
  const p = loadSidebar(ctx);
  requestMemo().set(key, p);
  p.catch(() => requestMemo().delete(key));
  return p;
}

async function loadSidebar(ctx: ModuleContext): Promise<SidebarView> {
  ctx.requirePermission(P.use);
  const me = ctx.principal.id;
  // The member list loads on its own connection while the transaction runs; presence is part of the one query.
  const [people, rows] = await Promise.all([
    People.load(ctx),
    ctx.db.tx((sql) => sql<ChannelRow & MemberRow & { unread: number; mentioned: number; other_active: boolean }>`
      select c.*, m.role, m.last_read_seq, m.notify, m.muted, m.starred,
        (select count(*)::int from one_messaging.messages x where x.workspace_id = c.workspace_id and x.channel_id = c.id
           and x.seq > m.last_read_seq and (x.thread_root_id is null or x.also_in_channel) and x.author_id <> ${me} and x.deleted_at is null) as unread,
        (select count(*)::int from one_messaging.messages x where x.workspace_id = c.workspace_id and x.channel_id = c.id
           and x.seq > m.last_read_seq and x.author_id <> ${me} and x.deleted_at is null
           and (${me}::uuid = any(x.mentions) or x.mention_flags && array['channel','here'])) as mentioned,
        (c.kind = 'dm' and exists (select 1 from one_messaging.presence pr where pr.workspace_id = c.workspace_id
           and pr.principal_id::text = any(string_to_array(c.dm_key, ',')) and pr.principal_id <> ${me}
           and pr.last_active_at > now() - ${`${ACTIVE_MS / 1000} seconds`}::interval)) as other_active
      from one_messaging.channel_members m
      join one_messaging.channels c on c.id = m.channel_id and c.workspace_id = m.workspace_id
      where m.workspace_id = ${ctx.workspace.id} and m.principal_id = ${me}
        and (c.archived_at is null or c.last_message_at > now() - interval '7 days')
      order by c.last_message_at desc nulls last`),
  ]);
  const channels: SidebarChannel[] = rows.map((r) => {
    const dm = r.kind === "dm" || r.kind === "group_dm";
    const ppl = dm ? dmPeople(r, people, me) : undefined;
    const isDirect = r.kind === "dm";
    return {
      id: r.id, kind: r.kind, name: channelTitle(r, people, me), slug: r.slug,
      unread: r.unread, mentions: dm ? r.unread : r.mentioned, muted: r.muted, starred: r.starred,
      lastMessageAt: iso(r.last_message_at), archived: !!r.archived_at,
      ...(ppl ? { people: ppl } : {}),
      ...(isDirect && ppl?.[0] ? { active: ppl[0].kind === "agent" || r.other_active } : {}),
    };
  });
  return { me: people.get(me), channels, canCreate: ctx.can(P.create), canBrowse: ctx.can(P.browse) };
}

/* ───────── reading ───────── */

export async function messagesPage(ctx: ModuleContext, channelId: string, opts: { beforeSeq?: number; afterSeq?: number; aroundId?: string; limit?: number; /** Find the channel by its name instead (channelId ignored), e.g. "general" for the chat home. */ slug?: string } = {}): Promise<MessagePage> {
  ctx.requirePermission(P.use);
  if (!opts.slug && !/^[0-9a-f-]{36}$/i.test(channelId)) throw notFound();
  const limit = Math.min(Math.max(opts.limit ?? PAGE, 1), 100);
  const ws = ctx.workspace.id;
  const me = ctx.principal.id;
  // Round trips are the whole cost here (~0.1 s each on staging, and each statement with parameters takes two), so
  // the channel, the caller's membership, the member count, the messages and their reactions / files / pins / agent
  // runs come back from ONE statement, while the member list loads on its own connection. Messages are only read
  // when the caller may read the channel (member, or public channel + browse permission); RLS limits all rows to
  // the workspace.
  // Never wait for the member list INSIDE the transaction: it needs its own pool connection, and with the pool full
  // of transactions each waiting for one, nothing moves (seen as a hung send under load). Load both, join after.
  const peopleP = People.load(ctx);
  peopleP.catch(() => undefined);
  const after = opts.afterSeq !== undefined;
  const top = opts.beforeSeq ?? Number.MAX_SAFE_INTEGER;
  const got = await ctx.db.tx(async (sql) => {
    const cols = sql(MSG_COLS.split(", "));
    const before = opts.aroundId && !after
      ? sql`coalesce((select seq + ${Math.floor(limit / 2) + 1} from one_messaging.messages where workspace_id = ${ws} and channel_id = (select id from c) and id = ${opts.aroundId}), ${top})`
      : sql`${top}`;
    const [row] = await sql<{ c: ChannelRow | null; m: MemberRow | null; n: number; msgs: MessageRow[]; reactions: ReactionRow[]; attachments: AttachmentRow[]; pins: { message_id: string }[]; runs: RunRow[] }>`
      with c as (select * from one_messaging.channels where workspace_id = ${ws} and ${opts.slug ? sql`slug = ${opts.slug} and kind in ('public', 'private')` : sql`id = ${channelId}`}),
      m as (select * from one_messaging.channel_members where workspace_id = ${ws} and channel_id = (select id from c) and principal_id = ${me}),
      -- Same rule as canReadRow: members; public channels with browse; an agent's Automations conversation for people who manage AI agents.
      ok as (select 1 from c where exists (select 1 from m)
        or (c.automation_agent_id is null and c.kind = 'public' and ${ctx.can(P.browse)}::boolean)
        or (c.automation_agent_id is not null and ${ctx.can(AGENTS_MANAGE)}::boolean)),
      msgs as (
        select ${cols} from one_messaging.messages
        where exists (select 1 from ok) and workspace_id = ${ws} and channel_id = (select id from c) and (thread_root_id is null or also_in_channel)
          -- A deleted message is listed only while it heads replies (see lib/messageList listed()).
          and (deleted_at is null or reply_count > 0)
          and ${after ? sql`seq > ${opts.afterSeq!}` : sql`seq < ${before}`}
        order by seq ${after ? sql`asc` : sql`desc`} limit ${after ? limit : limit + 1})
      select
        (select to_jsonb(c) from c) as c,
        (select to_jsonb(m) from m) as m,
        (select count(*)::int from one_messaging.channel_members where workspace_id = ${ws} and channel_id = (select id from c)) as n,
        coalesce((select jsonb_agg(to_jsonb(x) order by x.seq) from msgs x), '[]'::jsonb) as msgs,
        coalesce((select jsonb_agg(jsonb_build_object('message_id', r.message_id, 'emoji', r.emoji, 'principal_id', r.principal_id) order by r.created_at)
          from one_messaging.reactions r where r.workspace_id = ${ws} and r.message_id in (select id from msgs)), '[]'::jsonb) as reactions,
        coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'message_id', a.message_id, 'file_id', a.file_id, 'name', a.name, 'content_type', a.content_type, 'size_bytes', a.size_bytes) order by a.created_at)
          from one_messaging.attachments a where a.workspace_id = ${ws} and a.message_id in (select id from msgs)), '[]'::jsonb) as attachments,
        coalesce((select jsonb_agg(jsonb_build_object('message_id', p.message_id))
          from one_messaging.pins p where p.workspace_id = ${ws} and p.message_id in (select id from msgs)), '[]'::jsonb) as pins,
        coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'trigger_message_id', g.trigger_message_id, 'agent_id', g.agent_id, 'requested_by', g.requested_by, 'status', g.status,
            'steps', g.steps, 'pending_tool', g.pending_tool, 'error', g.error, 'reply_message_id', g.reply_message_id,
            'privately', exists(select 1 from one_messaging.messages rm where rm.workspace_id = ${ws} and rm.id = g.reply_message_id and rm.channel_id <> g.channel_id)) order by g.created_at)
          from one_messaging.agent_runs g where g.workspace_id = ${ws} and g.trigger_message_id in (select id from msgs)), '[]'::jsonb) as runs`;
    const c = row?.c ?? null;
    const member = row?.m ?? null;
    if (!c || !canReadRow(ctx, c, member)) throw notFound();
    let rows = row!.msgs; // ascending by seq
    let hasMore = false;
    if (!after) {
      hasMore = rows.length > limit;
      if (hasMore) rows = rows.slice(rows.length - limit); // drop the oldest (the extra one fetched to detect more)
    }
    // Cards resolve here so other apps' lookups join this transaction (one connection), as before W3.
    const cards = await resolveCards(ctx, rows);
    return { c, member, n: row!.n, rows, hasMore, cards, extras: { reactions: row!.reactions, attachments: row!.attachments, pins: row!.pins, runs: row!.runs } as Extras };
  });
  const people = await peopleP;
  // Everything is loaded: hydrate only shapes the rows (no queries; the transaction has finished).
  const noQueries = (() => { throw new Error("messagesPage: hydrate must not query after the transaction"); }) as unknown as Sql;
  return { channel: channelViewOf(ctx, got.c, got.member, people, got.n), messages: await hydrate(noQueries, ctx, got.rows, people, { extras: got.extras, cards: got.cards }), hasMore: got.hasMore };
}

export async function getMessage(ctx: ModuleContext, messageId: string): Promise<MessageView> {
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, messageId);
    await readable(sql, ctx, r.channel_id);
    return (await hydrate(sql, ctx, [r], people))[0]!;
  });
}

async function messageRow(sql: Sql, ctx: ModuleContext, id: string): Promise<MessageRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound("Message not found.");
  const [r] = await sql<MessageRow>`select ${sql(MSG_COLS.split(", "))} from one_messaging.messages where workspace_id = ${ctx.workspace.id} and id = ${id}`;
  if (!r) throw notFound("Message not found.");
  return r;
}

export async function thread(ctx: ModuleContext, rootId: string): Promise<{ root: MessageView; replies: MessageView[]; channel: ChannelView; following: boolean }> {
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const root = await messageRow(sql, ctx, rootId);
    if (root.thread_root_id) throw notFound("Thread not found.");
    const { c, m } = await readableThread(sql, ctx, root);
    const replies = await sql<MessageRow>`select ${sql(MSG_COLS.split(", "))} from one_messaging.messages where workspace_id = ${ctx.workspace.id} and thread_root_id = ${root.id} and deleted_at is null order by seq asc limit 500`;
    const [f] = await sql<{ following: boolean }>`select following from one_messaging.thread_follows where workspace_id = ${ctx.workspace.id} and root_id = ${root.id} and principal_id = ${ctx.principal.id}`;
    const views = await hydrate(sql, ctx, [root, ...replies], people);
    return { root: views[0]!, replies: views.slice(1), channel: await channelView(sql, ctx, c, m, people), following: !!f?.following };
  });
}

/* ───────── posting ───────── */

export interface PostInput {
  channelId: string;
  body?: string;
  threadRootId?: string | null;
  alsoInChannel?: boolean;
  attachmentIds?: string[];
  card?: (EntityRef & { verb?: string }) | null;
  kind?: "user" | "system" | "card";
  unfurl?: boolean;
  /** Agent replies: the run that authorises posting without channel membership (agents are never added as members). */
  agentRunId?: string;
  /** Chosen by the sender's tab: the same key from the same author posts once (retry / resend after reload). */
  clientKey?: string | null;
}

/**
 * Messages a tab sent to one channel before the current one and has no answer for yet (see API.md `earlier`). Each
 * request carries them, so the order holds and none is lost when the tab closes while earlier posts are still on
 * their way: whichever request reaches the server first posts them in order; the key makes every later copy a no-op.
 * A message that fails here is left to its own request (which reports the error); the rest still go.
 */
export async function postEarlier(ctx: ModuleContext, items: PostInput[]): Promise<{ carried: { clientKey: string; message: MessageView }[]; alreadyPosted: string[] }> {
  const keys = items.map((x) => x.clientKey).filter((k): k is string => !!k);
  if (!keys.length) return { carried: [], alreadyPosted: [] };
  const rows = await ctx.db.tx((sql) => sql<{ client_key: string }>`select client_key from one_messaging.messages
      where workspace_id = ${ctx.workspace.id} and author_id = ${ctx.principal.id} and client_key = any(${keys}::text[])`);
  const have = new Set(rows.map((r) => r.client_key));
  const carried: { clientKey: string; message: MessageView }[] = [];
  for (const x of items) {
    if (!x.clientKey || have.has(x.clientKey)) continue;
    try {
      // Its own request may still be in flight: postMessage waits on the channel lock, then finds it by key.
      carried.push({ clientKey: x.clientKey, message: (await postMessage(ctx, x)).message });
    } catch {
      /* its own request reports it */
    }
  }
  return { carried, alreadyPosted: [...have] };
}

export async function postMessage(ctx: ModuleContext, input: PostInput): Promise<PostResult> {
  ctx.requirePermission(P.use);
  const body = (input.body ?? "").replace(/\r\n?/g, "\n").trimEnd();
  if (body.length > MAX_BODY) throw bad(`Messages can be up to ${MAX_BODY} characters.`);
  const attachmentIds = (input.attachmentIds ?? []).slice(0, 10);
  if (!body.trim() && !attachmentIds.length && !input.card) throw bad("Write a message first.");
  // Send latency (W2 checker 4: ~4.3 s). Queries inside one transaction run one after another (~0.2 s each on the
  // shared database), so the send path uses as few statements as possible. The people list and the AI gate load
  // side by side before the transaction: never inside it (a transaction waiting on the pool can starve it).
  const me = ctx.principal.id;
  // Closed gate: require() says why (checker 7: a used-up daily allowance read as "paid plan" / "Something went wrong").
  // The reason costs a second gate read: only when a person posts in a workspace that has chat agents to trigger.
  const [people, aiOn] = await Promise.all([People.load(ctx), ctx.ai.isEnabled("messaging.agent_reply")]);
  const aiGate: "on" | "limit" | "off" = aiOn ? "on"
    : ctx.principal.kind === "user" && chatAgents(people).length ? await ctx.ai.require("messaging.agent_reply").then(() => "on" as const, gateReason)
    : "off";

  const result = await ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    // Channel lock + your membership + "already posted with this key?" in one statement. (A concurrent first attempt
    // still in flight is not visible here; the insert below handles that case.)
    const [lock] = await sql<ChannelRow & { member: MemberRow | null; again_id: string | null }>`select c.*,
          (select to_jsonb(m) from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id and m.principal_id = ${me}) as member,
          ${input.clientKey ? sql`(select x.id from one_messaging.messages x where x.workspace_id = c.workspace_id and x.author_id = ${me} and x.client_key = ${input.clientKey})` : sql`null::uuid`} as again_id
        from one_messaging.channels c where c.workspace_id = ${ws} and c.id = ${input.channelId} for update of c`;
    const parsed = parseMentions(body);
    const mentionIds = parsed.ids.filter((id) => people.has(id) && id !== me);
    const flags = ctx.can(P.broadcast) ? parsed.flags : [];
    const agentIds = new Set(chatAgents(people));
    const mentionedAgents = mentionIds.filter((id) => agentIds.has(id));
    if (!lock) throw notFound();
    const { member: m0, again_id, ...c } = lock;
    // Already posted (the first attempt landed but its answer was lost): the same message, nothing new.
    if (again_id) return { message: (await hydrate(sql, ctx, [await messageRow(sql, ctx, again_id)], people))[0]!, notice: null };
    let m = m0;
    let viaRun = false;
    if (input.agentRunId) {
      const [r] = await sql`select 1 from one_messaging.agent_runs where workspace_id = ${ws} and id = ${input.agentRunId} and agent_id = ${me} and channel_id = ${c.id} and status = 'running'`;
      viaRun = !!r;
    }
    if (!canReadRow(ctx, c, m) && !viaRun) throw notFound();
    if (c.archived_at) throw bad("This channel is archived.");
    if (!m && !viaRun && !c.automation_agent_id) {
      // Posting in a public channel you can see joins it (same as pressing Join). Not an Automations conversation:
      // who reads it follows the AI-agents permission, never a membership left behind.
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id) values (${ws}, ${c.id}, ${me}) on conflict do nothing`;
      m = await membership(sql, ctx, c.id);
      await ctx.realtime.publish(`messaging:me:${me}`, { t: "sidebar" });
    }
    let root: MessageRow | null = null;
    if (input.threadRootId) {
      root = await messageRow(sql, ctx, input.threadRootId);
      if (root.channel_id !== c.id || root.thread_root_id) throw bad("You can only reply to a message in this conversation.");
      if (root.deleted_at && root.reply_count === 0) throw bad("That message was deleted.");
    }
    const kind = input.kind ?? (input.card ? "card" : "user");
    const readsIt = !root || !!input.alsoInChannel;
    // One statement: next sequence number, the message, your read position, and the members to notify.
    const [row] = await sql<MessageRow & { members_json: MemberRow[] }>`with s as (
        update one_messaging.channels set last_seq = last_seq + 1, last_message_at = now() where id = ${c.id} and workspace_id = ${ws} returning last_seq),
      ins as (insert into one_messaging.messages
        (workspace_id, channel_id, seq, thread_root_id, also_in_channel, author_id, kind, body, mentions, mention_flags, card, unfurl_disabled, client_key)
        select ${ws}, ${c.id}, s.last_seq, ${root?.id ?? null}, ${!!(root && input.alsoInChannel)}, ${me}, ${kind}, ${body}, ${mentionIds}::uuid[], ${flags}::text[],
          ${input.card ? sql.json(input.card) : null}, ${input.unfurl === false}, ${input.clientKey ?? null} from s
        on conflict (workspace_id, author_id, client_key) where client_key is not null do nothing
        returning ${sql(MSG_COLS.split(", "))}),
      rd as (update one_messaging.channel_members set last_read_seq = greatest(last_read_seq, (select seq from ins))
        where ${readsIt} and workspace_id = ${ws} and channel_id = ${c.id} and principal_id = ${me} returning 1)
      select ins.*, (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from one_messaging.channel_members x where x.workspace_id = ${ws} and x.channel_id = ${c.id}) as members_json
      from ins`;
    if (!row) {
      // Same key posted by a concurrent attempt that committed while this one waited: that message, nothing new
      // (the sequence number taken here stays unused, which readers tolerate).
      const [first] = input.clientKey ? await sql<{ id: string }>`select id from one_messaging.messages where workspace_id = ${ws} and author_id = ${me} and client_key = ${input.clientKey}` : [];
      if (!first) throw new ChatError(409, "Could not send. Try again.");
      return { message: (await hydrate(sql, ctx, [await messageRow(sql, ctx, first.id)], people))[0]!, notice: null };
    }
    const { members_json, ...msg } = row as MessageRow & { members_json: MemberRow[] };
    const seq = Number(msg.seq);
    if (attachmentIds.length) {
      const att = await sql<{ id: string }>`update one_messaging.attachments set message_id = ${msg.id}
        where workspace_id = ${ws} and id = any(${attachmentIds}::uuid[]) and channel_id = ${c.id} and uploaded_by = ${me} and message_id is null returning id`;
      if (att.length !== attachmentIds.length) throw bad("An attachment could not be found. Upload it again.");
    }
    if (root) {
      await sql`update one_messaging.messages set reply_count = reply_count + 1, last_reply_at = now(),
          reply_participants = case when ${me}::uuid = any(reply_participants) then reply_participants else (reply_participants || ${me}::uuid) end
        where workspace_id = ${ws} and id = ${root.id}`;
      const followers = [...new Set([me, root.author_id, ...mentionIds])].filter((id) => people.has(id));
      await Promise.all(followers.map((pid) => sql`insert into one_messaging.thread_follows (workspace_id, root_id, principal_id, last_read_seq) values (${ws}, ${root.id}, ${pid}, ${pid === me ? seq : 0})
          on conflict (root_id, principal_id) do update set last_read_seq = case when excluded.principal_id = ${me}::uuid then excluded.last_read_seq else one_messaging.thread_follows.last_read_seq end`));
    }
    // Side effects that need nothing but the new row start now and run alongside notifications. Every one of them
    // is awaited (settled) before the transaction callback returns, also on failure: a query still running after
    // the rollback would run outside this transaction (review W2_FIX_4).
    const side: Promise<unknown>[] = [];
    try {
    if (body && input.unfurl !== false && extractUrls(body).length) side.push(ctx.jobs.enqueue("messaging.unfurl", { messageId: msg.id }, { maxAttempts: 2 }));
    if (kind === "user") side.push(ctx.audit.log({ action: "messaging.message.posted", targetType: "message", targetId: msg.id, data: { channelId: c.id, threadRootId: root?.id ?? null } }));
    side.push(ctx.realtime.publish(`messaging:channel:${c.id}`, root ? { t: "reply", id: msg.id, rootId: root.id, seq, alsoInChannel: msg.also_in_channel } : { t: "new", id: msg.id, seq }));
    side.push(ctx.events.publish("messaging.message.posted", { channelId: c.id, messageId: msg.id, authorId: me, threadRootId: root?.id ?? null, mentions: mentionIds }));

    // Notifications
    // Includes you if you just joined above (an earlier statement), as before.
    const members = members_json;
    side.push(indexMessage(ctx, c, msg, members.map((x) => x.principal_id), people));
    const memberIds = new Set(members.map((x) => x.principal_id));
    const byId = new Map(members.map((x) => [x.principal_id, x]));
    const dm = c.kind === "dm" || c.kind === "group_dm";
    const title = channelTitle(c, people, me);
    const author = people.name(me) ?? "Someone";
    const text = snippet(plainText(body, (id) => people.name(id)) || (attachmentIds.length ? "Shared a file" : input.card ? "Shared a card" : ""), 180);
    const link = root ? ctx.href("c", c.id, "t", root.id) : `${ctx.href("c", c.id)}?m=${msg.id}`;
    const isUser = (id: string) => people.get(id).kind === "user";
    const silenced = (id: string) => { const x = byId.get(id); return !!x && (x.muted || x.notify === "none"); };
    const sent = new Set<string>([me]);
    const send = async (to: string[], kind: string, t: string) => {
      const list = to.filter((id) => !sent.has(id) && isUser(id) && people.has(id));
      if (!list.length) return;
      list.forEach((id) => sent.add(id));
      await ctx.notify({ to: list, kind, title: t, body: text, link, groupKey: root ? `messaging:thread:${root.id}` : `messaging:channel:${c.id}` });
    };
    // Only people in the conversation are notified (a mentioned non-member may lack access to the channel).
    await send(mentionIds.filter((id) => memberIds.has(id) && !silenced(id)), "messaging.mention", dm ? `${author} mentioned you` : `${author} mentioned you in #${title}`);
    if (flags.length) {
      let everyone = [...memberIds].filter((id) => !silenced(id));
      if (!flags.includes("channel")) { const active = await presenceMap(sql, ctx, everyone); everyone = everyone.filter((id) => active.has(id)); }
      await send(everyone, "messaging.mention", `${author} notified #${title}`);
    }
    if (dm) await send([...memberIds].filter((id) => !silenced(id)), "messaging.direct_message", c.kind === "dm" ? `${author} sent you a message` : `${author} in ${title}`);
    if (root) {
      const f = await sql<{ principal_id: string }>`select principal_id from one_messaging.thread_follows where workspace_id = ${ws} and root_id = ${root.id} and following`;
      await send(f.map((x) => x.principal_id).filter((id) => memberIds.has(id) && !silenced(id)), "messaging.thread_reply", `${author} replied in a thread${dm ? "" : ` in #${title}`}`);
    }
    if (!dm && (!root || input.alsoInChannel)) await send(members.filter((x) => x.notify === "all" && !x.muted).map((x) => x.principal_id), "messaging.channel_message", `${author} in #${title}`);

    // Agents: mentioned agents, or the other side of a direct conversation with an agent.
    const triggerAgents = new Set(mentionedAgents);
    if (dm) for (const id of (c.dm_key ?? "").split(",")) if (agentIds.has(id) && id !== me) triggerAgents.add(id);
    let notice: PostResult["notice"] = null;
    let runs = false;
    if (triggerAgents.size && people.get(me).kind === "user") {
      // Paused on the AI team page: no run starts (whatever the AI gate says); the message shows why, persistently.
      const paused = [...triggerAgents].filter((id) => people.paused(id));
      const active = [...triggerAgents].filter((id) => !people.paused(id));
      const rootFor = dm && !root ? msg.id : (root?.id ?? msg.id);
      for (const agentId of paused) {
        await sql`insert into one_messaging.agent_runs (workspace_id, agent_id, requested_by, channel_id, trigger_message_id, thread_root_id, status, error, finished_at)
          values (${ws}, ${agentId}, ${me}, ${c.id}, ${msg.id}, ${rootFor}, 'failed', ${pausedText(people.name(agentId) ?? "This agent")}, now())`;
        runs = true;
      }
      if (!active.length) { /* nothing to start */ }
      else if (aiGate === "off") {
        // AI off (free workspace): no job; a lasting note under the message says so (checker 11 MAJOR 2), plus the toast.
        for (const agentId of active) {
          await sql`insert into one_messaging.agent_runs (workspace_id, agent_id, requested_by, channel_id, trigger_message_id, thread_root_id, status, error, finished_at)
            values (${ws}, ${agentId}, ${me}, ${c.id}, ${msg.id}, ${rootFor}, 'failed', ${aiOffRunText(people.name(agentId) ?? "This agent", AI_COMING_TEXT)}, now())`;
        }
        runs = true;
        notice = "ai_off";
      }
      else if (!ctx.can(P.agents)) notice = "agent_no_permission";
      else if (aiGate === "limit") {
        // Today's allowance is used up: no job; the message says so under it (persistent, like a paused agent).
        for (const agentId of active) {
          await sql`insert into one_messaging.agent_runs (workspace_id, agent_id, requested_by, channel_id, trigger_message_id, thread_root_id, status, error, finished_at)
            values (${ws}, ${agentId}, ${me}, ${c.id}, ${msg.id}, ${rootFor}, 'failed', ${ALLOWANCE_USED}, now())`;
        }
        runs = true;
        notice = "ai_limit";
      }
      else {
        for (const agentId of active) {
          const [run] = await sql<{ id: string }>`insert into one_messaging.agent_runs (workspace_id, agent_id, requested_by, channel_id, trigger_message_id, thread_root_id)
            values (${ws}, ${agentId}, ${me}, ${c.id}, ${msg.id}, ${rootFor}) returning id`;
          await ctx.jobs.enqueue("messaging.agent_reply", { runId: run!.id }, { maxAttempts: 2 });
          runs = true;
        }
      }
    }
    // After the agent runs exist, so the returned message shows "working on it".
    const view = (await hydrate(sql, ctx, [msg], people, { fresh: { attachments: attachmentIds.length > 0, runs } }))[0]!;
    await settleAll(side);
    return { message: view, notice };
    } finally {
      await Promise.allSettled(side);
    }
  });
  return result;
}

/** State of one agent run, for whoever can read its conversation. */
export async function runState(ctx: ModuleContext, runId: string) {
  ctx.requirePermission(P.use);
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<{ id: string; kind: string; status: string; error: string | null; channel_id: string; thread_root_id: string; reply_message_id: string | null; correlation_id: string | null; replied_status: string | null; replied_at: Date | null }>`
      select id, kind, status, error, channel_id, thread_root_id, reply_message_id, correlation_id, replied_status, replied_at from one_messaging.agent_runs where workspace_id = ${ctx.workspace.id} and id = ${runId}`;
    if (!r) throw notFound("Run not found.");
    await readableThread(sql, ctx, await messageRow(sql, ctx, r.thread_root_id));
    return { id: r.id, kind: r.kind, status: r.status, error: r.error, conversationId: r.channel_id, threadRootId: r.thread_root_id, replyId: r.reply_message_id, correlationId: r.correlation_id, replied: r.replied_status ? { status: r.replied_status, at: iso(r.replied_at) } : null };
  });
}

const AUTOMATION_FIXED = "This is an AI agent's Automations conversation: people who manage AI agents can read it; it has no members to change.";
export const pausedText = (name: string) => `${name} is paused. Someone who manages AI agents can resume it on the AI team page.`;
export const noChatText = (name: string) => `${name} isn't allowed to use Chat, so it can't answer here. Someone who manages AI agents can allow Chat for it on the AI team page.`;

/** Wait for all; then fail with the first failure, if any. */
async function settleAll(ps: Promise<unknown>[]) {
  for (const r of await Promise.allSettled(ps)) if (r.status === "rejected") throw r.reason;
}

async function indexMessage(ctx: ModuleContext, c: ChannelRow, msg: MessageRow, memberIds: string[], people: People) {
  if (msg.deleted_at || !msg.body.trim()) return;
  const where = !c.automation_agent_id && (c.kind === "public" || c.kind === "private") ? `#${c.name}` : channelTitle(c, people, msg.author_id);
  await ctx.search.index({
    type: "message", id: msg.id,
    title: `${people.name(msg.author_id) ?? "Message"} in ${where}`,
    body: plainText(msg.body, (id) => people.name(id)).slice(0, 4000),
    url: msg.thread_root_id ? ctx.href("c", c.id, "t", msg.thread_root_id) : `${ctx.href("c", c.id)}?m=${msg.id}`,
    permission: c.kind === "public" ? P.browse : P.use,
    ...(c.kind === "public" ? {} : { visibleTo: memberIds }),
    updatedAt: iso(msg.created_at) ?? undefined,
  });
}

export async function editMessage(ctx: ModuleContext, messageId: string, body: string): Promise<MessageView> {
  ctx.requirePermission(P.use);
  const text = body.replace(/\r\n?/g, "\n").trimEnd();
  if (!text.trim()) throw bad("A message can't be empty. Delete it instead.");
  if (text.length > MAX_BODY) throw bad(`Messages can be up to ${MAX_BODY} characters.`);
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, messageId);
    const { c } = await readable(sql, ctx, r.channel_id);
    if (r.author_id !== ctx.principal.id || r.kind !== "user") throw new ChatError(403, "You can only edit your own messages.");
    if (r.deleted_at) throw bad("That message was deleted.");
    const parsed = parseMentions(text);
    const ids = parsed.ids.filter((id) => people.has(id));
    const flags = ctx.can(P.broadcast) ? parsed.flags : [];
    const [u] = await sql<MessageRow>`update one_messaging.messages set body = ${text}, mentions = ${ids}::uuid[], mention_flags = ${flags}::text[], edited_at = now(), unfurls = null
      where workspace_id = ${ctx.workspace.id} and id = ${r.id} returning ${sql(MSG_COLS.split(", "))}`;
    if (extractUrls(text).length) await ctx.jobs.enqueue("messaging.unfurl", { messageId: r.id }, { maxAttempts: 2, key: r.id });
    await ctx.audit.log({ action: "messaging.message.edited", targetType: "message", targetId: r.id, data: { channelId: c.id } });
    const members = await sql<{ principal_id: string }>`select principal_id from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}`;
    await indexMessage(ctx, c, u!, members.map((x) => x.principal_id), people);
    await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "update", id: r.id, rootId: r.thread_root_id });
    await ctx.events.publish("messaging.message.edited", { channelId: c.id, messageId: r.id });
    return (await hydrate(sql, ctx, [u!], people))[0]!;
  });
}

export async function deleteMessage(ctx: ModuleContext, messageId: string): Promise<void> {
  ctx.requirePermission(P.use);
  const fileIds = await ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, messageId);
    const { c } = await readable(sql, ctx, r.channel_id);
    if (r.deleted_at) return [];
    const own = r.author_id === ctx.principal.id;
    if (r.kind === "system" || (!own && !ctx.can(P.moderate))) throw new ChatError(403, "You can only delete your own messages.");
    const files = await sql<{ file_id: string }>`delete from one_messaging.attachments where workspace_id = ${ctx.workspace.id} and message_id = ${r.id} returning file_id`;
    await sql`delete from one_messaging.reactions where workspace_id = ${ctx.workspace.id} and message_id = ${r.id}`;
    await sql`delete from one_messaging.pins where workspace_id = ${ctx.workspace.id} and message_id = ${r.id}`;
    await sql`update one_messaging.messages set body = '', mentions = '{}', mention_flags = '{}', card = null, unfurls = null, deleted_at = now()
      where workspace_id = ${ctx.workspace.id} and id = ${r.id}`;
    if (r.thread_root_id) await sql`update one_messaging.messages t set
        reply_count = (select count(*)::int from one_messaging.messages x where x.workspace_id = t.workspace_id and x.thread_root_id = t.id and x.deleted_at is null),
        last_reply_at = (select max(x.created_at) from one_messaging.messages x where x.workspace_id = t.workspace_id and x.thread_root_id = t.id and x.deleted_at is null),
        reply_participants = coalesce((select array_agg(distinct x.author_id) from one_messaging.messages x where x.workspace_id = t.workspace_id and x.thread_root_id = t.id and x.deleted_at is null), '{}')
      where t.workspace_id = ${ctx.workspace.id} and t.id = ${r.thread_root_id}`;
    await ctx.audit.log({ action: "messaging.message.deleted", targetType: "message", targetId: r.id, data: { channelId: c.id, byModerator: !own } });
    await ctx.search.remove("message", r.id);
    await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "update", id: r.id, rootId: r.thread_root_id });
    await ctx.events.publish("messaging.message.deleted", { channelId: c.id, messageId: r.id });
    return files.map((f) => f.file_id);
  });
  for (const id of fileIds) await ctx.files.remove(id).catch(() => undefined);
}

export async function toggleReaction(ctx: ModuleContext, messageId: string, emoji: string): Promise<MessageView> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, messageId);
    const { c, m } = await readable(sql, ctx, r.channel_id);
    if (!m && c.kind !== "public") throw notFound();
    if (r.deleted_at) throw bad("That message was deleted.");
    const ws = ctx.workspace.id;
    const del = await sql`delete from one_messaging.reactions where workspace_id = ${ws} and message_id = ${r.id} and principal_id = ${ctx.principal.id} and emoji = ${emoji} returning 1`;
    if (!del.length) {
      const [{ n } = { n: 0 }] = await sql<{ n: number }>`select count(distinct emoji)::int as n from one_messaging.reactions where workspace_id = ${ws} and message_id = ${r.id}`;
      if (n >= 20) throw bad("This message has the maximum number of different reactions.");
      await sql`insert into one_messaging.reactions (workspace_id, message_id, principal_id, emoji) values (${ws}, ${r.id}, ${ctx.principal.id}, ${emoji}) on conflict do nothing`;
    }
    await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "update", id: r.id, rootId: r.thread_root_id });
    return (await hydrate(sql, ctx, [r], people, { resolveCards: false }))[0]!;
  });
}

export async function setPin(ctx: ModuleContext, messageId: string, pinned: boolean): Promise<void> {
  ctx.requirePermission(P.use);
  await ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, messageId);
    const { c, m } = await readable(sql, ctx, r.channel_id);
    if (!m || c.archived_at) throw new ChatError(403, "Join the conversation to pin messages.");
    if (r.deleted_at) throw bad("That message was deleted.");
    if (pinned) {
      const [{ n } = { n: 0 }] = await sql<{ n: number }>`select count(*)::int as n from one_messaging.pins where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}`;
      if (n >= 100) throw bad("A conversation can have up to 100 pinned messages.");
      await sql`insert into one_messaging.pins (workspace_id, channel_id, message_id, pinned_by) values (${ctx.workspace.id}, ${c.id}, ${r.id}, ${ctx.principal.id}) on conflict do nothing`;
    } else await sql`delete from one_messaging.pins where workspace_id = ${ctx.workspace.id} and message_id = ${r.id}`;
    await ctx.audit.log({ action: pinned ? "messaging.message.pinned" : "messaging.message.unpinned", targetType: "message", targetId: r.id, data: { channelId: c.id } });
    await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "update", id: r.id, rootId: r.thread_root_id });
  });
}

export async function markRead(ctx: ModuleContext, channelId: string, seq: number): Promise<void> {
  ctx.requirePermission(P.use);
  await ctx.db.tx(async (sql) => {
    const u = await sql`update one_messaging.channel_members set last_read_seq = greatest(last_read_seq, least(${seq}, (select last_seq from one_messaging.channels where id = ${channelId} and workspace_id = ${ctx.workspace.id})))
      where workspace_id = ${ctx.workspace.id} and channel_id = ${channelId} and principal_id = ${ctx.principal.id} and last_read_seq < ${seq} returning 1`;
    if (u.length) await ctx.realtime.publish(`messaging:me:${ctx.principal.id}`, { t: "read", channelId });
  });
}

export async function setThreadFollow(ctx: ModuleContext, rootId: string, following: boolean): Promise<void> {
  ctx.requirePermission(P.use);
  await ctx.db.tx(async (sql) => {
    const r = await messageRow(sql, ctx, rootId);
    await readable(sql, ctx, r.channel_id);
    await sql`insert into one_messaging.thread_follows (workspace_id, root_id, principal_id, following) values (${ctx.workspace.id}, ${r.id}, ${ctx.principal.id}, ${following})
      on conflict (root_id, principal_id) do update set following = excluded.following`;
  });
}

/* ───────── channels ───────── */

async function systemLine(sql: Sql, ctx: ModuleContext, c: { id: string }, body: string) {
  const [{ last_seq } = { last_seq: "0" }] = await sql<{ last_seq: string }>`update one_messaging.channels set last_seq = last_seq + 1, last_message_at = coalesce(last_message_at, now()) where id = ${c.id} and workspace_id = ${ctx.workspace.id} returning last_seq`;
  const [row] = await sql<{ id: string }>`insert into one_messaging.messages (workspace_id, channel_id, seq, author_id, kind, body, mentions) values (${ctx.workspace.id}, ${c.id}, ${Number(last_seq)}, ${ctx.principal.id}, 'system', ${body}, ${parseMentions(body).ids}::uuid[]) returning id`;
  await sql`update one_messaging.channel_members set last_read_seq = greatest(last_read_seq, ${Number(last_seq)}) where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id} and principal_id = ${ctx.principal.id}`;
  await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "new", id: row!.id, seq: Number(last_seq) });
}

export async function createChannel(ctx: ModuleContext, input: { name: string; kind: "public" | "private"; topic?: string; description?: string; memberIds?: string[] }): Promise<{ id: string }> {
  ctx.requirePermission(P.use);
  ctx.requirePermission(P.create);
  const err = channelNameError(input.name ?? "");
  if (err) throw bad(err);
  if (input.kind !== "public" && input.kind !== "private") throw bad("Choose public or private.");
  const slug = slugify(input.name);
  const people = await People.load(ctx);
  const memberIds = [...new Set([ctx.principal.id, ...(input.memberIds ?? [])])].filter((id) => people.has(id)).slice(0, 500);
  return ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    const [dup] = await sql`select 1 from one_messaging.channels where workspace_id = ${ws} and slug = ${slug}`;
    if (dup) throw new ChatError(409, `#${slug} already exists. Pick another name.`);
    const [c] = await sql<ChannelRow>`insert into one_messaging.channels (workspace_id, kind, name, slug, topic, description)
      values (${ws}, ${input.kind}, ${slug}, ${slug}, ${(input.topic ?? "").slice(0, 250)}, ${(input.description ?? "").slice(0, 1000)}) returning *`;
    for (const id of memberIds) {
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, role) values (${ws}, ${c!.id}, ${id}, ${id === ctx.principal.id ? "owner" : "member"}) on conflict do nothing`;
      await ctx.realtime.publish(`messaging:me:${id}`, { t: "sidebar" });
    }
    await systemLine(sql, ctx, c!, `<@${ctx.principal.id}> created this channel.`);
    await ctx.audit.log({ action: "messaging.channel.created", targetType: "channel", targetId: c!.id, data: { kind: input.kind, slug } });
    await ctx.events.publish("messaging.channel.created", { channelId: c!.id, kind: input.kind });
    return { id: c!.id };
  });
}

export async function updateChannel(ctx: ModuleContext, channelId: string, patch: { name?: string; topic?: string; description?: string; archived?: boolean }): Promise<void> {
  ctx.requirePermission(P.use);
  await ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    if (c.automation_agent_id) throw bad(AUTOMATION_FIXED);
    const ws = ctx.workspace.id;
    const topicOnly = patch.name === undefined && patch.archived === undefined && patch.description === undefined;
    // Any member may change the topic (like a whiteboard); renaming/archiving needs ownership or the manage permission.
    if (!(topicOnly && m) && !canManageRow(ctx, c, m)) throw new ChatError(403, "Only the channel owner or an admin can change this.");
    if (patch.name !== undefined) {
      const err = channelNameError(patch.name);
      if (err) throw bad(err);
      const slug = slugify(patch.name);
      if (slug !== c.slug) {
        const [dup] = await sql`select 1 from one_messaging.channels where workspace_id = ${ws} and slug = ${slug} and id <> ${c.id}`;
        if (dup) throw new ChatError(409, `#${slug} already exists.`);
        await sql`update one_messaging.channels set name = ${slug}, slug = ${slug} where workspace_id = ${ws} and id = ${c.id}`;
        await systemLine(sql, ctx, c, `<@${ctx.principal.id}> renamed the channel to #${slug}.`);
      }
    }
    if (patch.topic !== undefined && patch.topic !== c.topic) {
      await sql`update one_messaging.channels set topic = ${patch.topic.slice(0, 250)} where workspace_id = ${ws} and id = ${c.id}`;
      await systemLine(sql, ctx, c, patch.topic ? `<@${ctx.principal.id}> set the topic: ${patch.topic.slice(0, 250)}` : `<@${ctx.principal.id}> cleared the topic.`);
    }
    if (patch.description !== undefined) await sql`update one_messaging.channels set description = ${patch.description.slice(0, 1000)} where workspace_id = ${ws} and id = ${c.id}`;
    if (patch.archived !== undefined) {
      if (c.is_default && patch.archived) throw bad("The default channel can't be archived.");
      if (patch.archived && !c.archived_at) await systemLine(sql, ctx, c, `<@${ctx.principal.id}> archived this channel.`);
      await sql`update one_messaging.channels set archived_at = ${patch.archived ? new Date() : null} where workspace_id = ${ws} and id = ${c.id}`;
      if (patch.archived) await ctx.events.publish("messaging.channel.archived", { channelId: c.id });
    }
    await ctx.audit.log({ action: "messaging.channel.updated", targetType: "channel", targetId: c.id, data: { fields: Object.keys(patch) } });
    await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "channel" });
    const members = await sql<{ principal_id: string }>`select principal_id from one_messaging.channel_members where workspace_id = ${ws} and channel_id = ${c.id}`;
    for (const x of members) await ctx.realtime.publish(`messaging:me:${x.principal_id}`, { t: "sidebar" });
  });
}

export async function joinChannel(ctx: ModuleContext, channelId: string): Promise<void> {
  ctx.requirePermission(P.use);
  await ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    if (c.automation_agent_id) throw bad(AUTOMATION_FIXED);
    if (m) return;
    if (c.archived_at) throw bad("This channel is archived.");
    await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, last_read_seq) values (${ctx.workspace.id}, ${c.id}, ${ctx.principal.id}, ${c.last_seq}) on conflict do nothing`;
    await systemLine(sql, ctx, c, `<@${ctx.principal.id}> joined.`);
    await ctx.realtime.publish(`messaging:me:${ctx.principal.id}`, { t: "sidebar" });
    await ctx.events.publish("messaging.member.joined", { channelId: c.id, principalId: ctx.principal.id });
  });
}

export async function addMembers(ctx: ModuleContext, channelId: string, ids: string[]): Promise<number> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    if (c.automation_agent_id) throw bad(AUTOMATION_FIXED);
    if (c.kind === "dm" || c.kind === "group_dm") throw bad("Start a new group conversation to add people.");
    if (!m && !canManageRow(ctx, c, m)) throw new ChatError(403, "Join the channel to add people.");
    if (c.archived_at) throw bad("This channel is archived.");
    let n = 0;
    for (const id of [...new Set(ids)].filter((x) => people.has(x)).slice(0, 200)) {
      const r = await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id) values (${ctx.workspace.id}, ${c.id}, ${id}) on conflict do nothing returning 1`;
      if (!r.length) continue;
      n++;
      await systemLine(sql, ctx, c, `<@${ctx.principal.id}> added <@${id}>.`);
      await ctx.realtime.publish(`messaging:me:${id}`, { t: "sidebar" });
      await ctx.events.publish("messaging.member.joined", { channelId: c.id, principalId: id });
    }
    if (n) {
      await ctx.audit.log({ action: "messaging.channel.members_added", targetType: "channel", targetId: c.id, data: { count: n } });
      await reindexChannel(sql, ctx, c.id, people);
    }
    return n;
  });
}

export async function removeMember(ctx: ModuleContext, channelId: string, principalId: string): Promise<void> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  await ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    if (c.automation_agent_id) throw bad(AUTOMATION_FIXED);
    const self = principalId === ctx.principal.id;
    if (c.kind === "dm") throw bad("You can't leave a direct conversation. Mute it instead.");
    if (c.is_default && self) throw bad("Everyone stays in the default channel. Mute it instead.");
    if (!self && !canManageRow(ctx, c, m)) throw new ChatError(403, "Only the channel owner or an admin can remove people.");
    const r = await sql`delete from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id} and principal_id = ${principalId} returning 1`;
    if (!r.length) return;
    await systemLine(sql, ctx, c, self ? `<@${principalId}> left.` : `<@${ctx.principal.id}> removed <@${principalId}>.`);
    await ctx.audit.log({ action: "messaging.channel.member_removed", targetType: "channel", targetId: c.id, data: { principalId } });
    await ctx.realtime.publish(`messaging:me:${principalId}`, { t: "sidebar" });
    await ctx.events.publish("messaging.member.left", { channelId: c.id, principalId });
    await reindexChannel(sql, ctx, c.id, people);
  });
}

export async function setPrefs(ctx: ModuleContext, channelId: string, prefs: { notify?: "all" | "mentions" | "none"; muted?: boolean; starred?: boolean }): Promise<void> {
  ctx.requirePermission(P.use);
  if (prefs.notify && !["all", "mentions", "none"].includes(prefs.notify)) throw bad("Unknown notification setting.");
  await ctx.db.tx(async (sql) => {
    const m = await membership(sql, ctx, channelId);
    if (!m) throw notFound();
    await sql`update one_messaging.channel_members set notify = ${prefs.notify ?? m.notify}, muted = ${prefs.muted ?? m.muted}, starred = ${prefs.starred ?? m.starred}
      where workspace_id = ${ctx.workspace.id} and channel_id = ${channelId} and principal_id = ${ctx.principal.id}`;
    await ctx.realtime.publish(`messaging:me:${ctx.principal.id}`, { t: "sidebar" });
  });
}

/** Open (or create) the direct conversation with these people. Includes the caller. */
export async function openDm(ctx: ModuleContext, otherIds: string[]): Promise<{ id: string }> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  const me = ctx.principal.id;
  const ids = [...new Set([me, ...otherIds.map((x) => x.toLowerCase())])];
  if (ids.some((id) => !people.has(id))) throw bad("Someone in that list isn't in this workspace.");
  if (ids.some((id) => isSystemAgent(people.all().find((m) => m.principal.id === id)))) throw bad("The Automations agent doesn't take messages.");
  if (ids.length > MAX_GROUP_DM) throw bad(`Group conversations can have up to ${MAX_GROUP_DM} people. Create a private channel instead.`);
  const key = dmKey(ids);
  const kind: ChannelKind = ids.length <= 2 ? "dm" : "group_dm";
  return ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    const [found] = await sql<{ id: string }>`select id from one_messaging.channels where workspace_id = ${ws} and dm_key = ${key}`;
    if (found) {
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, notify) values (${ws}, ${found.id}, ${me}, 'all') on conflict do nothing`;
      return { id: found.id };
    }
    const [c] = await sql<{ id: string }>`insert into one_messaging.channels (workspace_id, kind, dm_key) values (${ws}, ${kind}, ${key})
      on conflict (workspace_id, dm_key) where dm_key is not null do update set dm_key = excluded.dm_key returning id`;
    for (const id of ids) {
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, notify) values (${ws}, ${c!.id}, ${id}, 'all') on conflict do nothing`;
      await ctx.realtime.publish(`messaging:me:${id}`, { t: "sidebar" });
    }
    await ctx.events.publish("messaging.channel.created", { channelId: c!.id, kind });
    return { id: c!.id };
  });
}

export async function browse(ctx: ModuleContext, q = ""): Promise<{ id: string; name: string; topic: string; description: string; members: number; joined: boolean; archived: boolean }[]> {
  ctx.requirePermission(P.use);
  ctx.requirePermission(P.browse);
  return ctx.db.tx(async (sql) => {
    const rows = await sql<{ id: string; name: string; topic: string; description: string; members: number; joined: boolean; archived: boolean }>`
      select c.id, c.name, c.topic, c.description, c.archived_at is not null as archived,
        (select count(*)::int from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id) as members,
        exists (select 1 from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id and m.principal_id = ${ctx.principal.id}) as joined
      from one_messaging.channels c
      where c.workspace_id = ${ctx.workspace.id} and (c.kind = 'public' or exists (select 1 from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id and m.principal_id = ${ctx.principal.id} and c.kind = 'private'))
        and (${q} = '' or c.name ilike ${`%${q.replace(/[%_\\]/g, "\\$&")}%`} or c.topic ilike ${`%${q.replace(/[%_\\]/g, "\\$&")}%`})
      order by c.archived_at is not null, c.last_message_at desc nulls last limit 200`;
    return rows;
  });
}

export async function channelDetails(ctx: ModuleContext, channelId: string): Promise<ChannelDetails> {
  const people = await People.load(ctx);
  return ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    const ws = ctx.workspace.id;
    const members = await sql<{ principal_id: string; role: "owner" | "member" }>`select principal_id, role from one_messaging.channel_members where workspace_id = ${ws} and channel_id = ${c.id} order by joined_at limit 500`;
    const active = await presenceMap(sql, ctx, members.map((x) => x.principal_id));
    const pinRows = await sql<MessageRow>`select ${sql(MSG_COLS.split(", ").map((x) => x))} from one_messaging.messages where workspace_id = ${ws} and id in (select message_id from one_messaging.pins where workspace_id = ${ws} and channel_id = ${c.id}) order by seq desc`;
    const files = await sql<{ id: string; file_id: string; name: string; content_type: string; size_bytes: string; created_at: Date; uploaded_by: string }>`
      select id, file_id, name, content_type, size_bytes, created_at, uploaded_by from one_messaging.attachments where workspace_id = ${ws} and channel_id = ${c.id} and message_id is not null order by created_at desc limit 100`;
    const feeds = await sql<{ id: string; event_type: string; paused: boolean }>`select id, event_type, paused from one_messaging.channel_feeds where workspace_id = ${ws} and channel_id = ${c.id} order by created_at`;
    const dm = c.kind === "dm" || c.kind === "group_dm";
    return {
      channel: await channelView(sql, ctx, c, m, people),
      members: members.map((x) => ({ ...people.get(x.principal_id), role: x.role, active: people.get(x.principal_id).kind === "agent" || active.has(x.principal_id) })),
      pins: await hydrate(sql, ctx, pinRows, people),
      files: files.map((f) => ({ id: f.id, name: f.name, contentType: f.content_type, size: Number(f.size_bytes), url: attachmentUrl(ctx, f.id), createdAt: iso(f.created_at)!, uploadedBy: people.name(f.uploaded_by) ?? "Former member" })),
      feeds: feeds.map((f) => ({ id: f.id, eventType: f.event_type, label: FEED_BY_TYPE.get(f.event_type)?.label ?? f.event_type, paused: f.paused })),
      availableFeeds: dm ? [] : FEEDS.filter((f) => ctx.modules.isActive(f.module) && !feeds.some((x) => x.event_type === f.type)).map((f) => ({ type: f.type, label: `${moduleLabel(f.module)}: ${f.label}` })),
      canManageFeeds: !dm && ctx.can(P.feeds),
    };
  });
}

function moduleLabel(id: string) {
  return id === "crm" ? "CRM" : id === "erp" ? "Operations" : id === "marketing" ? "Marketing" : id;
}

/* ───────── feeds ───────── */

export async function addFeed(ctx: ModuleContext, channelId: string, eventType: string): Promise<void> {
  ctx.requirePermission(P.feeds);
  const def = FEED_BY_TYPE.get(eventType);
  if (!def) throw bad("Unknown update type.");
  await ctx.db.tx(async (sql) => {
    const { c } = await readable(sql, ctx, channelId);
    if (c.kind === "dm" || c.kind === "group_dm") throw bad("Updates can only be posted to channels.");
    await sql`insert into one_messaging.channel_feeds (workspace_id, channel_id, event_type, created_by) values (${ctx.workspace.id}, ${c.id}, ${eventType}, ${ctx.principal.id}) on conflict (channel_id, event_type) do update set paused = false`;
    await ctx.audit.log({ action: "messaging.feed.added", targetType: "channel", targetId: c.id, data: { eventType } });
    await systemLine(sql, ctx, c, `<@${ctx.principal.id}> will now see ${def.label.toLowerCase()} here.`);
  });
}

export async function removeFeed(ctx: ModuleContext, feedId: string): Promise<void> {
  ctx.requirePermission(P.feeds);
  await ctx.db.tx(async (sql) => {
    const [f] = await sql<{ channel_id: string; event_type: string }>`delete from one_messaging.channel_feeds where workspace_id = ${ctx.workspace.id} and id = ${feedId} returning channel_id, event_type`;
    if (!f) throw notFound("Update not found.");
    await ctx.audit.log({ action: "messaging.feed.removed", targetType: "channel", targetId: f.channel_id, data: { eventType: f.event_type } });
  });
}

/** Event handler body: post a live card into every channel that follows this event type. Runs as Automations. */
export async function deliverFeed(ctx: ModuleContext, ev: { id: string; type: string; payload: unknown }, subId: string): Promise<void> {
  const def = FEED_BY_TYPE.get(ev.type);
  if (!def) return;
  const { pickId } = await import("../lib/text");
  const id = pickId(ev.payload, def.idKeys);
  if (!id) return;
  const channels = await ctx.db.tx((sql) => sql<{ channel_id: string }>`select f.channel_id from one_messaging.channel_feeds f
    join one_messaging.channels c on c.id = f.channel_id and c.workspace_id = f.workspace_id
    where f.workspace_id = ${ctx.workspace.id} and f.event_type = ${ev.type} and not f.paused and c.archived_at is null`);
  // Dedupe per channel in the same transaction as the post: a failure in one channel is retried on redelivery
  // without re-posting into the channels that already got the card.
  for (const ch of channels) {
    await ctx.db.tx(async (sql) => {
      const first = await sql`insert into one_messaging.processed_events (workspace_id, event_id, sub_id, channel_id) values (${ctx.workspace.id}, ${ev.id}, ${subId}, ${ch.channel_id}) on conflict do nothing returning 1`;
      if (!first.length) return;
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id) values (${ctx.workspace.id}, ${ch.channel_id}, ${ctx.principal.id}) on conflict do nothing`;
      await postMessage(ctx, { channelId: ch.channel_id, body: "", card: { module: def.module, entity: def.entity, id, verb: def.verb }, kind: "card", unfurl: false });
    });
  }
}

/* ───────── presence ───────── */

export async function heartbeat(ctx: ModuleContext): Promise<void> {
  ctx.requirePermission(P.use);
  if (ctx.principal.kind !== "user") return;
  await ctx.db.tx(async (sql) => {
    await sql`insert into one_messaging.presence (workspace_id, principal_id, last_active_at) values (${ctx.workspace.id}, ${ctx.principal.id}, now())
      on conflict (workspace_id, principal_id) do update set last_active_at = now()`;
  });
}

export async function setStatus(ctx: ModuleContext, input: { text?: string; emoji?: string; expiresInMinutes?: number | null }): Promise<void> {
  ctx.requirePermission(P.use);
  const exp = input.expiresInMinutes ? new Date(Date.now() + Math.min(input.expiresInMinutes, 60 * 24 * 30) * 60_000) : null;
  await ctx.db.tx(async (sql) => {
    await sql`insert into one_messaging.presence (workspace_id, principal_id, status_text, status_emoji, status_expires_at) values (${ctx.workspace.id}, ${ctx.principal.id}, ${(input.text ?? "").slice(0, 100) || null}, ${(input.emoji ?? "").slice(0, 16) || null}, ${exp})
      on conflict (workspace_id, principal_id) do update set status_text = excluded.status_text, status_emoji = excluded.status_emoji, status_expires_at = excluded.status_expires_at`;
  });
}

export async function presence(ctx: ModuleContext, ids: string[]): Promise<Record<string, { active: boolean; status: string | null }>> {
  ctx.requirePermission(P.use);
  const list = ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 200);
  if (!list.length) return {};
  return ctx.db.tx(async (sql) => {
    const rows = await sql<{ principal_id: string; active: boolean; status: string | null }>`select principal_id, coalesce(last_active_at > now() - interval '2 minutes', false) as active,
        case when status_expires_at is null or status_expires_at > now() then nullif(trim(coalesce(status_emoji, '') || ' ' || coalesce(status_text, '')), '') end as status
      from one_messaging.presence where workspace_id = ${ctx.workspace.id} and principal_id = any(${list}::uuid[])`;
    return Object.fromEntries(rows.map((r) => [r.principal_id, { active: r.active, status: r.status }]));
  });
}

/* ───────── attachments ───────── */

export function attachmentUrl(ctx: ModuleContext, attachmentId: string) {
  return `/api/w/${encodeURIComponent(ctx.workspace.slug)}/messaging/attachments/${attachmentId}`;
}

/** Download with access checked now (not at upload time): readable channel, attachment posted (or yours, pending). */
export async function downloadAttachment(ctx: ModuleContext, attachmentId: string): Promise<{ name: string; contentType: string; data: Uint8Array } | null> {
  ctx.requirePermission(P.use);
  if (!/^[0-9a-f-]{36}$/i.test(attachmentId)) return null;
  const a = await ctx.db.tx(async (sql) => {
    const [row] = await sql<{ file_id: string; channel_id: string; message_id: string | null; uploaded_by: string; name: string; content_type: string }>`
      select file_id, channel_id, message_id, uploaded_by, name, content_type from one_messaging.attachments where workspace_id = ${ctx.workspace.id} and id = ${attachmentId}`;
    if (!row) return null;
    if (!row.message_id && row.uploaded_by !== ctx.principal.id) return null;
    const c = await channelRow(sql, ctx, row.channel_id);
    if (!c || !canReadRow(ctx, c, await membership(sql, ctx, c.id))) return null;
    const [m] = row.message_id ? await sql<{ deleted_at: Date | null }>`select deleted_at from one_messaging.messages where workspace_id = ${ctx.workspace.id} and id = ${row.message_id}` : [{ deleted_at: null }];
    return m && !m.deleted_at ? row : null;
  });
  if (!a) return null;
  const f = await ctx.files.get(a.file_id);
  return f ? { name: a.name, contentType: a.content_type, data: f.data } : null;
}

/** Private conversations: search visibility follows current membership. Called after joins/removals. */
async function reindexChannel(sql: Sql, ctx: ModuleContext, channelId: string, people: People) {
  const c = await channelRow(sql, ctx, channelId);
  if (!c || c.kind === "public") return;
  const members = await sql<{ principal_id: string }>`select principal_id from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}`;
  const rows = await sql<MessageRow>`select ${sql(MSG_COLS.split(", "))} from one_messaging.messages where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}
    and deleted_at is null and kind <> 'system' order by seq desc limit 2000`;
  for (const r of rows) await indexMessage(ctx, c, r, members.map((x) => x.principal_id), people);
}

export async function uploadAttachment(ctx: ModuleContext, channelId: string, file: { name: string; contentType: string; data: Uint8Array }): Promise<AttachmentView> {
  ctx.requirePermission(P.use);
  ctx.requirePermission("core.files.upload");
  const members = await ctx.db.tx(async (sql) => {
    const { c, m } = await readable(sql, ctx, channelId);
    if (!m && c.kind !== "public") throw notFound();
    if (c.archived_at) throw bad("This channel is archived.");
    const rows = await sql<{ principal_id: string }>`select principal_id from one_messaging.channel_members where workspace_id = ${ctx.workspace.id} and channel_id = ${c.id}`;
    return { kind: c.kind, ids: rows.map((r) => r.principal_id) };
  });
  const name = (file.name || "file").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 200);
  // Stored readable only by the uploader through core; everyone else downloads through our attachments route, which
  // checks access to the channel at request time (so joins and removals apply to old files too).
  void members;
  const stored = await ctx.files.put({ name, contentType: file.contentType || "application/octet-stream", data: file.data, visibleTo: [ctx.principal.id] });
  const [a] = await ctx.db.tx((sql) => sql<{ id: string }>`insert into one_messaging.attachments (workspace_id, channel_id, file_id, name, content_type, size_bytes, uploaded_by)
    values (${ctx.workspace.id}, ${channelId}, ${stored.id}, ${name}, ${stored.contentType}, ${stored.size}, ${ctx.principal.id}) returning id`);
  return { id: a!.id, name, contentType: stored.contentType, size: stored.size, url: attachmentUrl(ctx, a!.id) };
}

/* ───────── mentions / activity ───────── */

export async function activity(ctx: ModuleContext): Promise<{ message: MessageView; channelName: string; reason: "mention" | "thread" }[]> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  const me = ctx.principal.id;
  return ctx.db.tx(async (sql) => {
    const rows = await sql<MessageRow & { reason: "mention" | "thread" }>`
      select ${sql(MSG_COLS.split(", ").map((x) => `x.${x}`) as never)}, case when ${me}::uuid = any(x.mentions) or x.mention_flags && array['channel','here'] then 'mention' else 'thread' end as reason
      from one_messaging.messages x
      join one_messaging.channel_members m on m.channel_id = x.channel_id and m.workspace_id = x.workspace_id and m.principal_id = ${me}
      where x.workspace_id = ${ctx.workspace.id} and x.deleted_at is null and x.author_id <> ${me} and x.created_at > now() - interval '60 days'
        and (${me}::uuid = any(x.mentions) or x.mention_flags && array['channel','here']
             or (x.thread_root_id is not null and exists (select 1 from one_messaging.thread_follows f where f.workspace_id = x.workspace_id and f.root_id = x.thread_root_id and f.principal_id = ${me} and f.following)))
      order by x.created_at desc limit 50`;
    const chans = await sql<ChannelRow>`select * from one_messaging.channels where workspace_id = ${ctx.workspace.id} and id = any(${[...new Set(rows.map((r) => r.channel_id))]}::uuid[])`;
    const name = new Map(chans.map((c) => [c.id, !c.automation_agent_id && (c.kind === "public" || c.kind === "private") ? `#${c.name}` : channelTitle(c, people, me)]));
    const views = await hydrate(sql, ctx, rows, people);
    return views.map((v, i) => ({ message: v, channelName: name.get(v.channelId) ?? "", reason: rows[i]!.reason }));
  });
}

/* ───────── search ───────── */

export async function searchMessages(ctx: ModuleContext, q: string, limit = 40, opts: { onBehalf?: boolean } = {}): Promise<{ results: { message: MessageView; channelName: string }[]; query: import("../lib/text").SearchQuery }> {
  ctx.requirePermission(P.use);
  const { parseSearchQuery, toTsQuery } = await import("../lib/text");
  const query = parseSearchQuery(q.slice(0, 300));
  const people = await People.load(ctx);
  const me = ctx.principal.id;
  const fromIds = query.from.flatMap((f) => {
    if (/^[0-9a-f-]{36}$/i.test(f)) return [f.toLowerCase()];
    if (f === "me") return [me];
    const l = f.toLowerCase();
    return people.all().filter((m) => m.principal.name.toLowerCase().includes(l) || (m.principal.email ?? "").toLowerCase().startsWith(l)).map((m) => m.principal.id);
  });
  const ts = toTsQuery(query.text);
  if (!ts && !query.from.length && !query.in.length && !query.hasFile && !query.hasLink) return { results: [], query };
  if (query.from.length && !fromIds.length) return { results: [], query };
  const browse = ctx.can(P.browse);
  const requester = opts.onBehalf && ctx.triggeredBy && ctx.triggeredBy !== me ? ctx.triggeredBy : null;
  return ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    const rows = await sql<MessageRow>`
      select ${sql(MSG_COLS.split(", ").map((x) => `x.${x}`) as never)} from one_messaging.messages x
      join one_messaging.channels c on c.id = x.channel_id and c.workspace_id = x.workspace_id
      where x.workspace_id = ${ws} and x.deleted_at is null and x.kind <> 'system'
        and (exists (select 1 from one_messaging.channel_members m where m.workspace_id = x.workspace_id and m.channel_id = x.channel_id and m.principal_id = ${me})
             or (c.kind = 'public' and ${browse}))
        and (${!requester} or exists (select 1 from one_messaging.channel_members m2 where m2.workspace_id = x.workspace_id and m2.channel_id = x.channel_id and m2.principal_id = ${requester ?? me}))
        and (${ts}::text is null or x.body_tsv @@ to_tsquery('simple', ${ts}))
        and (${fromIds.length === 0} or x.author_id = any(${fromIds}::uuid[]))
        and (${query.in.length === 0} or c.slug = any(${query.in}::text[]))
        and (${!query.hasFile} or exists (select 1 from one_messaging.attachments a where a.workspace_id = x.workspace_id and a.message_id = x.id))
        and (${!query.hasLink} or x.body ~* 'https?://')
        and (${query.after}::date is null or x.created_at >= ${query.after}::date)
        and (${query.before}::date is null or x.created_at < ${query.before}::date)
      order by ${ts ? sql`ts_rank(x.body_tsv, to_tsquery('simple', ${ts})) desc, x.created_at desc` : sql`x.created_at desc`}
      limit ${Math.min(limit, 100)}`;
    const chans = await sql<ChannelRow>`select * from one_messaging.channels where workspace_id = ${ws} and id = any(${[...new Set(rows.map((r) => r.channel_id))]}::uuid[])`;
    const name = new Map(chans.map((c) => [c.id, !c.automation_agent_id && (c.kind === "public" || c.kind === "private") ? `#${c.name}` : channelTitle(c, people, me)]));
    const views = await hydrate(sql, ctx, rows, people, { resolveCards: false });
    return { results: views.map((v) => ({ message: v, channelName: name.get(v.channelId) ?? "" })), query };
  });
}

/* ───────── setup ───────── */

/**
 * Idempotent: default channels exist and every user is in #general and #random.
 * One write statement (data-modifying CTEs) so activation costs a fixed number of round trips, not one per row:
 * members load (overlapped with BEGIN) + core's tx setup + this statement + COMMIT.
 */
export async function ensureDefaults(ctx: ModuleContext): Promise<void> {
  // Loaded before the tx, never awaited inside it: it needs its own pool connection, and transactions waiting for
  // one while holding theirs can exhaust the pool (W3: hung sends).
  const users = (await People.load(ctx)).users();
  await ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    // The default channel is found by is_default, not slug, so a renamed #general is never recreated.
    // A new #general follows the headline app updates once, at creation (feeds join only `gen`); removing them later
    // sticks. Cards only ever arrive from apps that are on, so this is harmless while CRM/Operations are off.
    // CTEs share one snapshot, so `chans` unions the freshly inserted rows with the ones that already existed.
    await sql`with gen as (
        insert into one_messaging.channels (workspace_id, kind, name, slug, topic, is_default)
        select ${ws}, 'public', 'general', 'general', 'Announcements and company-wide conversation', true
        where not exists (select 1 from one_messaging.channels where workspace_id = ${ws} and is_default)
        on conflict do nothing returning id),
      fd as (
        insert into one_messaging.channel_feeds (workspace_id, channel_id, event_type, created_by)
        select ${ws}, gen.id, t, ${ctx.principal.id} from gen, unnest(${DEFAULT_FEEDS}::text[]) t on conflict do nothing returning 1),
      rnd as (
        insert into one_messaging.channels (workspace_id, kind, name, slug, topic)
        values (${ws}, 'public', 'random', 'random', 'Everything else') on conflict do nothing returning id),
      chans as (
        select id from gen union select id from rnd
        union select id from one_messaging.channels where workspace_id = ${ws} and (is_default or slug = 'random')),
      mem as (
        insert into one_messaging.channel_members (workspace_id, channel_id, principal_id)
        select ${ws}, chans.id, u from chans, unnest(${users}::uuid[]) u on conflict do nothing returning 1)
      select (select count(*) from fd) as feeds, (select count(*) from mem) as members`;
  });
}

export async function onMemberJoined(ctx: ModuleContext, principalId: string): Promise<void> {
  await ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    const chans = await sql<{ id: string }>`select id from one_messaging.channels where workspace_id = ${ws} and is_default and archived_at is null`;
    for (const c of chans) {
      const r = await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, last_read_seq)
        values (${ws}, ${c.id}, ${principalId}, (select last_seq from one_messaging.channels where id = ${c.id})) on conflict do nothing returning 1`;
      if (r.length) await systemLine(sql, ctx, c, `<@${principalId}> joined the team.`);
    }
  });
}

export async function onMemberRemoved(ctx: ModuleContext, principalId: string): Promise<void> {
  const people = await People.load(ctx); // before the tx (see ensureDefaults)
  await ctx.db.tx(async (sql) => {
    // Channels: removed. Direct conversations stay readable for the others.
    const left = await sql<{ channel_id: string }>`delete from one_messaging.channel_members m using one_messaging.channels c
      where m.workspace_id = ${ctx.workspace.id} and m.principal_id = ${principalId} and c.id = m.channel_id and c.kind in ('public','private') returning m.channel_id`;
    for (const x of left) await reindexChannel(sql, ctx, x.channel_id, people);
    await sql`delete from one_messaging.presence where workspace_id = ${ctx.workspace.id} and principal_id = ${principalId}`;
  });
}

/* ───────── cross-module export ───────── */

/** When a tool runs on someone's behalf (ctx.triggeredBy), that person must be able to read the channel too. */
async function requesterCanRead(sql: Sql, ctx: ModuleContext, c: ChannelRow) {
  const who = ctx.triggeredBy;
  if (!who || who === ctx.principal.id) return true;
  if (await membership(sql, ctx, c.id, who)) return true;
  return false; // public channels: require membership too (the requester's browse permission is not visible here)
}

export async function postFromModule(ctx: ModuleContext, input: { channel: string; text?: string; card?: EntityRef; threadRootId?: string }, opts: { onBehalf?: boolean } = {}) {
  const ref = (input.channel ?? "").trim().replace(/^#/, "");
  if (!ref) throw bad("Say which channel to post in.");
  const id = await ctx.db.tx(async (sql) => {
    const [c] = /^[0-9a-f-]{36}$/i.test(ref)
      ? await sql<{ id: string }>`select id from one_messaging.channels where workspace_id = ${ctx.workspace.id} and id = ${ref}`
      : await sql<{ id: string }>`select id from one_messaging.channels where workspace_id = ${ctx.workspace.id} and slug = ${slugify(ref)}`;
    if (!c) return null;
    if (opts.onBehalf) {
      const row = await channelRow(sql, ctx, c.id);
      if (!row || !(await requesterCanRead(sql, ctx, row))) return null;
    }
    return c.id;
  });
  if (!id) throw notFound(`No channel called ${input.channel}.`);
  const card = input.card ? { module: input.card.module, entity: input.card.entity, id: input.card.id } : null;
  const r = await postMessage(ctx, { channelId: id, body: input.text ?? "", card, threadRootId: input.threadRootId ?? null, ...(card && !input.text ? { kind: "card" as const } : {}) });
  return { messageId: r.message.id, channelId: id, url: r.message.threadRootId ? ctx.href("c", id, "t", r.message.threadRootId) : `${ctx.href("c", id)}?m=${r.message.id}` };
}

/* ───────── internal helpers used by jobs ───────── */

export {
  messageRow as _messageRow, channelRow as _channelRow, hydrate as _hydrate, membership as _membership, canReadRow as _canReadRow,
  canManageRow as _canManageRow, systemLine as _systemLine, reindexChannel as _reindexChannel, notFound as _notFound, bad as _bad,
};
export type { ChannelRow as _ChannelRow, MemberRow as _MemberRow };
