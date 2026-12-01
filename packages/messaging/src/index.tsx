/**
 * @one/messaging — team chat: channels, direct messages, threads, mentions, reactions, files, search, presence,
 * pins, link previews, live cards from the other apps, and AI agents as members (AI-gated).
 * Owner: the messaging role. Contract: @one/contract 1.3.0 (attention + flows: server/health.ts).
 */
import "./augment";
import { defineModule, job, on, PermissionDeniedError, type EventSubscription } from "@one/contract";
import { FEEDS, feedSubscriptionId } from "./lib/feeds";
import { snippet } from "./lib/text";
import { handleApi } from "./server/api";
import * as s from "./server/service";
import { agentReplyJob, unfurlJob } from "./server/jobs";
import { agentActivity, agentChannels, messageAgent, setAgentChannels } from "./server/automations";
import { seedDemo } from "./server/seed";
import { attention, flows } from "./server/health";
import { ChatPage, HomeWidget } from "./ui/pages";

// Other apps' event types are not in our type registry (their augmentations live in their packages), so the
// subscriptions are built untyped; deliverFeed reads the payload defensively.
const feedSubs = FEEDS.map((f): EventSubscription<any> => ({
  id: feedSubscriptionId(f.type),
  type: f.type as any,
  handler: async (ev, ctx) => s.deliverFeed(ctx, ev as { id: string; type: string; payload: unknown }, feedSubscriptionId(f.type)),
}));

const definition = defineModule({
  id: "messaging",
  name: "Chat",
  description: "Channels, direct messages and threads for your team and your AI agents.",
  icon: "messages-square",
  sidePane: { label: "Chat", icon: "messages-square" },
  nav: [
    { label: "Conversations", path: "", icon: "messages-square" },
    { label: "Mentions", path: "mentions", icon: "at-sign" },
    { label: "Search messages", path: "search", icon: "search" },
  ],
  permissions: [
    { key: "messaging.chat.use", label: "Use chat", description: "Send and read messages in conversations they belong to.", defaultRoles: ["admin", "member", "guest"] },
    { key: "messaging.channel.browse", label: "See and join public channels", defaultRoles: ["admin", "member"] },
    { key: "messaging.channel.create", label: "Create channels", defaultRoles: ["admin", "member"] },
    { key: "messaging.channel.manage", label: "Manage any channel", description: "Rename, archive and remove people from channels they don't own.", defaultRoles: ["admin"] },
    { key: "messaging.message.moderate", label: "Delete anyone's messages", defaultRoles: ["admin"] },
    { key: "messaging.mention.broadcast", label: "Use @channel and @here", defaultRoles: ["admin", "member"] },
    { key: "messaging.feeds.manage", label: "Choose app updates posted to channels", defaultRoles: ["admin"] },
    { key: "messaging.agent.invoke", label: "Ask AI agents in chat", defaultRoles: ["admin", "member"] },
  ],
  events: {
    emits: [
      "messaging.message.posted", "messaging.message.edited", "messaging.message.deleted", "messaging.channel.created",
      "messaging.channel.archived", "messaging.member.joined", "messaging.member.left", "messaging.agent.acted",
      "messaging.agent.replied",
    ],
    consumes: [
      on("member-joined-default-channels", "core.member.joined", async (ev, ctx) => {
        await s.ensureDefaults(ctx);
        await s.onMemberJoined(ctx, ev.payload.principalId);
      }),
      on("member-removed-leave-channels", "core.member.removed", async (ev, ctx) => s.onMemberRemoved(ctx, ev.payload.principalId)),
      ...feedSubs,
    ],
  },
  jobs: [
    job("messaging.unfurl", async (p, ctx) => unfurlJob(ctx, p.messageId)),
    job("messaging.agent_reply", async (p, ctx) => agentReplyJob(ctx, p.runId, p.confirmed)),
  ],
  ai: [
    { id: "messaging.agent_reply", label: "Agents in chat", description: "Mention an agent (or message it directly) and it replies, looking up or changing records in your apps with your permission." },
    { id: "messaging.catch_up", label: "Catch me up", description: "A short summary of what you missed in a conversation." },
  ],
  notifications: [
    { kind: "messaging.mention", label: "Someone mentions me", defaultChannels: ["in_app", "email"] },
    { kind: "messaging.direct_message", label: "Direct messages", defaultChannels: ["in_app", "email"] },
    { kind: "messaging.thread_reply", label: "Replies in threads I follow", defaultChannels: ["in_app"] },
    { kind: "messaging.channel_message", label: "New messages in channels set to notify on every message", defaultChannels: ["in_app"] },
  ],
  onActivate: async (ctx) => s.ensureDefaults(ctx),
  // Unread mentions (and DMs) badge the Chat entry in the workspace nav and "Mentions" in the chat nav.
  navBadges: async (ctx): Promise<Record<string, number>> => {
    if (!ctx.can(s.P.use)) return {};
    const n = (await s.timed("navBadges", s.sidebar(ctx))).channels.reduce((a, c) => a + (c.muted ? 0 : c.mentions), 0);
    return n ? { "": n, mentions: n } : {};
  },
  // Contract 1.3.0: Home "Needs your attention" (unanswered DMs and mentions) + admin "Business health" (questions
  // to teammates in public channels; server/health.ts).
  attention,
  flows,
  authorizeChannel: async (key, ctx) => {
    const [kind, id] = key.split(":");
    if (kind === "me") return id === ctx.principal.id;
    if ((kind === "channel" || kind === "typing") && id) return s.canReadChannel(ctx, id);
    return false;
  },
  exports: {
    post: async (input, ctx) => s.postFromModule(ctx, input as never),
    // v1.2.1 (types in @one/contract): automation action + the AI team page.
    message_agent: async (input, ctx) => messageAgent(ctx, input as never),
    agent_channels: async (input, ctx) => agentChannels(ctx, input as never),
    set_agent_channels: async (input, ctx) => setAgentChannels(ctx, input as never),
    agent_activity: async (input, ctx) => agentActivity(ctx, input as never),
  },
  entities: {
    message: async (id, ctx) => {
      try {
        const m = await s.getMessage(ctx, id);
        if (m.deletedAt) return null;
        return { title: `Message from ${m.author.name}`, subtitle: snippet(m.body.replace(/<@[0-9a-f-]{36}>/gi, "@…"), 120) || undefined, url: m.threadRootId ? ctx.href("c", m.channelId, "t", m.threadRootId) : `${ctx.href("c", m.channelId)}?m=${m.id}`, icon: "message-square" };
      } catch (e) {
        if (e instanceof s.ChatError && e.status === 404) return null;
        throw e;
      }
    },
    channel: async (id, ctx) => {
      try {
        const p = await s.messagesPage(ctx, id, { limit: 1 });
        return { title: p.channel.kind === "public" || p.channel.kind === "private" ? `#${p.channel.name}` : p.channel.name, subtitle: p.channel.topic || undefined, fields: [{ label: "Members", value: String(p.channel.memberCount) }], url: ctx.href("c", id), icon: p.channel.kind === "private" ? "lock" : "hash" };
      } catch (e) {
        if (e instanceof s.ChatError && e.status === 404) return null;
        if (e instanceof PermissionDeniedError) throw e;
        throw e;
      }
    },
  },
  tools: [
    {
      id: "messaging.post_message",
      description: "Post a message in a chat channel (by name, e.g. \"sales\", or id). Use <@person-id> to mention someone.",
      inputSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" }, threadRootId: { type: "string" } }, required: ["channel", "text"] },
      permission: "messaging.chat.use",
      destructive: false,
      run: async (input, ctx) => {
        const i = (input ?? {}) as { channel?: string; text?: string; threadRootId?: string };
        return s.postFromModule(ctx, { channel: String(i.channel ?? ""), text: String(i.text ?? ""), threadRootId: i.threadRootId }, { onBehalf: true });
      },
    },
    {
      id: "messaging.search_messages",
      description: "Search chat messages the person can read. Supports from:name, in:#channel, has:file, before:/after:YYYY-MM-DD.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      permission: "messaging.chat.use",
      destructive: false,
      run: async (input, ctx) => {
        const r = await s.searchMessages(ctx, String((input as { query?: string })?.query ?? ""), 15, { onBehalf: true });
        return r.results.map((x) => ({ id: x.message.id, channel: x.channelName, author: x.message.author.name, at: x.message.createdAt, text: snippet(x.message.body, 300) }));
      },
    },
  ],
  page: (props) => <ChatPage {...props} />,
  api: handleApi,
  homeWidget: (props) => <HomeWidget {...props} />,
});

/** Demo content for POST /api/core/dev/seed (staging/dev only). */
export default { ...definition, seedDemo };
