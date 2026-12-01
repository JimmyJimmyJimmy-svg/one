/**
 * Contract 1.2.1, implemented by messaging:
 *  - messaging.message_agent: automation action "Message an agent" (one Automations conversation per agent, one thread
 *    per delivery, reply reported as event messaging.agent.replied);
 *  - messaging.agent_channels / set_agent_channels / agent_activity: the AI team page (/w/<ws>/agents/<id>).
 */
import "../augment";
import type { AgentActivityItem, MessageAgentInput, MessageAgentResult, ModuleContext, OneModuleCalls } from "@one/contract";
import { PermissionDeniedError } from "@one/contract";
import { gateReason } from "../lib/failure";
import { AI_COMING_TEXT } from "@one/ui";
import { automationLine, activityStatus, conversationLabel, deliveryBody, loopReason, MAX_DELIVERIES_PER_HOUR, toolsUsed } from "../lib/automation";
import {
  AGENTS_MANAGE, ChatError, P, People, _canManageRow, _canReadRow, _reindexChannel, _systemLine, chatAgents, noChatText, pausedText, postMessage,
  type _ChannelRow, type _MemberRow,
} from "./service";

const isId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x);

/** A non-system AI agent of this workspace, or a 404. */
function agentOf(people: People, agentId: unknown) {
  if (!isId(agentId) || !chatAgents(people).includes(agentId)) throw new ChatError(404, "No such AI agent in this workspace.");
  return { id: agentId, name: people.name(agentId) ?? "The agent" };
}

/* ───────── message an agent ───────── */

/** Deterministic client key: a retried call with the same correlation id finds its first delivery. */
const deliveryKey = (agentId: string, correlationId: string) => `automation:${agentId}:${correlationId}`.slice(0, 200);

/** The agent's Automations conversation (private, one per agent), created on first use, with these members. */
async function automationsChannel(ctx: ModuleContext, agentId: string, members: string[]): Promise<string> {
  return ctx.db.tx(async (sql) => {
    const ws = ctx.workspace.id;
    // Slug is internal (never shown: channelTitle names it "Automations · <agent>"); unique per agent.
    const slug = `automations-${agentId.replace(/-/g, "").slice(0, 12)}`;
    await sql`insert into one_messaging.channels (workspace_id, kind, name, slug, topic, automation_agent_id)
      values (${ws}, 'private', 'automations', ${slug}, 'Messages from automations to this AI agent. Each one is a thread.', ${agentId})
      on conflict do nothing`;
    const [c] = await sql<{ id: string }>`select id from one_messaging.channels where workspace_id = ${ws} and automation_agent_id = ${agentId}`;
    if (!c) throw new ChatError(409, "Could not set up the Automations conversation. Try again.");
    const added = await sql<{ principal_id: string }>`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id)
      select ${ws}, ${c.id}, u from unnest(${members}::uuid[]) u on conflict do nothing returning principal_id`;
    for (const a of added) await ctx.realtime.publish(`messaging:me:${a.principal_id}`, { t: "sidebar" });
    return c.id;
  });
}

function validate(input: MessageAgentInput) {
  const text = typeof input?.text === "string" ? input.text.trim() : "";
  if (!text) throw new ChatError(400, "text is required.");
  if (text.length > 4000) throw new ChatError(400, "text can be up to 4,000 characters.");
  const correlationId = typeof input.correlationId === "string" ? input.correlationId.trim() : "";
  if (!correlationId || correlationId.length > 200) throw new ChatError(400, "correlationId is required (up to 200 characters).");
  if (input.requestedBy !== null && input.requestedBy !== undefined && !isId(input.requestedBy)) throw new ChatError(400, "requestedBy must be a member id or null.");
  const src = input.source && typeof input.source === "object" ? input.source : { module: "core", label: "An automation" };
  const card = input.card && typeof input.card === "object" && typeof input.card.module === "string" && typeof input.card.entity === "string" && typeof input.card.id === "string"
    ? { module: input.card.module, entity: input.card.entity, id: input.card.id } : null;
  return { text, correlationId, card, source: { module: String(src.module ?? "core"), label: String(src.label ?? "An automation").slice(0, 200), ...(typeof src.url === "string" ? { url: src.url.slice(0, 500) } : {}) } };
}

export async function messageAgent(ctx: ModuleContext, input: MessageAgentInput): Promise<MessageAgentResult> {
  ctx.requirePermission(P.use);
  const v = validate(input);
  // Pause is read from the agent's context too: core's member list doesn't carry Principal.paused yet (walled).
  const [people, aiOn, agentCtx] = await Promise.all([
    People.load(ctx),
    ctx.ai.isEnabled("messaging.agent_reply").then((on) => on || ctx.ai.require("messaging.agent_reply").then(() => true, gateReason)),
    isId(input?.agentId) ? ctx.agents.context(input.agentId).catch(() => null) : Promise.resolve(null),
  ]);
  const agent = agentOf(people, input.agentId);
  // Only the workspace's automation runner (handlers/jobs) may name someone else as answerable; anyone else may
  // only name themselves (confirmations and the permission cap follow requestedBy).
  const named = input.requestedBy && people.get(input.requestedBy).kind === "user" && people.has(input.requestedBy) ? input.requestedBy : null;
  const requestedBy = named && (ctx.principal.system || named === ctx.principal.id) ? named : null;
  const ws = ctx.workspace.id;

  // Loop guard inputs (contract: refuse depth > 1; see lib/automation loopReason) and "same correlation id again"
  // (a retried automation step: the first delivery, nothing new) load side by side.
  const callerIsAgent = ctx.principal.kind === "agent" && !ctx.principal.system;
  const tb = ctx.triggeredBy;
  const triggeredByAgent = !!tb && tb !== ctx.principal.id && chatAgents(people).includes(tb);
  const [[again], recent] = await Promise.all([
    ctx.db.tx((sql) => sql<{ id: string; channel_id: string; trigger_message_id: string }>`select id, channel_id, trigger_message_id from one_messaging.agent_runs
      where workspace_id = ${ws} and agent_id = ${agent.id} and correlation_id = ${v.correlationId}`),
    // This agent's automation runs of the last hour: about the same record, or run for the person this automation
    // was set off by (core attributes an agent's change made for X to X, so its echo arrives as "triggered by X").
    ctx.db.tx((sql) => sql<{ status: string; finished_min: number | null; steps: { tool: string; ok: boolean }[]; same_card: boolean }>`
      select status, extract(epoch from (now() - finished_at)) / 60 as finished_min, steps,
        coalesce(${v.card ? sql`source->'card'->>'module' = ${v.card.module} and source->'card'->>'entity' = ${v.card.entity} and source->'card'->>'id' = ${v.card.id}` : sql`false`}, false) as same_card
      from one_messaging.agent_runs
      where workspace_id = ${ws} and agent_id = ${agent.id} and kind = 'automation' and created_at > now() - interval '1 hour'
        and (${v.card ? sql`source->'card'->>'id' = ${v.card.id}` : sql`false`} or (${tb ?? null}::uuid is not null and requested_by = ${tb ?? null}::uuid))`),
  ]);
  if (again) return { status: "sent", runId: again.id, conversationId: again.channel_id, messageId: again.trigger_message_id, url: ctx.href("c", again.channel_id, "t", again.trigger_message_id) };
  const facts = {
    callerIsAgent, triggeredByAgent, agentName: agent.name,
    recent: recent.map((r) => ({ sameCard: !!r.same_card, status: r.status, finishedMinutesAgo: r.finished_min === null ? null : Number(r.finished_min), steps: r.steps ?? [] })),
  };
  // The hourly allowance is only spent by calls that pass the other checks.
  let loop = loopReason({ ...facts, withinHourlyCap: true });
  if (!loop) loop = loopReason({ ...facts, withinHourlyCap: await ctx.rateLimit(`message_agent:${agent.id}`, MAX_DELIVERIES_PER_HOUR, 3600) });
  if (loop) {
    await ctx.audit.log({ action: "messaging.agent.automation_refused", targetType: "agent", targetId: agent.id, data: { correlationId: v.correlationId, reason: "loop" } });
    return { status: "loop_refused", message: loop };
  }
  if (people.paused(agent.id) || agentCtx?.paused) return { status: "paused", message: pausedText(agent.name) };
  if (aiOn !== true) return { status: "ai_off", message: aiOn === "limit" ? "Skipped: this workspace has used today's AI allowance (it turns back on at 00:00 UTC), so the agent wasn't messaged." : `Skipped: ${AI_COMING_TEXT.replace(/\.$/, "")}, so the agent wasn't messaged.` };

  // Members: the agent, and the automation runner that posts (an agent principal). People read it through the
  // AI-agents permission; a requester reads only their own delivery thread (service.readableThread).
  const members = [...new Set([agent.id, ...(ctx.principal.kind === "agent" ? [ctx.principal.id] : [])])];
  const channelId = await automationsChannel(ctx, agent.id, members);
  // A person calling (API test) must not also start a mention run: the agent's mention becomes its name.
  const text = ctx.principal.kind === "user" ? v.text.split(`<@${agent.id}>`).join(`@${agent.name}`) : v.text;
  const posted = await postMessage(ctx, { channelId, body: deliveryBody(v.source, text), card: v.card, kind: "user", unfurl: false, clientKey: deliveryKey(agent.id, v.correlationId) });
  const messageId = posted.message.id;
  const source = { ...v.source, ...(v.card ? { card: v.card } : {}) };
  const run = await ctx.db.tx(async (sql) => {
    const [ins] = await sql<{ id: string }>`insert into one_messaging.agent_runs (workspace_id, agent_id, requested_by, channel_id, trigger_message_id, thread_root_id, kind, correlation_id, source)
      values (${ws}, ${agent.id}, ${requestedBy}, ${channelId}, ${messageId}, ${messageId}, 'automation', ${v.correlationId}, ${sql.json(source)})
      on conflict (workspace_id, agent_id, correlation_id) where correlation_id is not null do nothing returning id`;
    if (!ins) {
      // A concurrent call with the same correlation id won: its run.
      const [first] = await sql<{ id: string }>`select id from one_messaging.agent_runs where workspace_id = ${ws} and agent_id = ${agent.id} and correlation_id = ${v.correlationId}`;
      return { id: first!.id, fresh: false };
    }
    await ctx.audit.log({ action: "messaging.agent.automation_message", targetType: "agent", targetId: agent.id, data: { correlationId: v.correlationId, source: v.source.label, requestedBy, messageId } });
    await ctx.jobs.enqueue("messaging.agent_reply", { runId: ins.id }, { maxAttempts: 2 });
    await ctx.realtime.publish(`messaging:channel:${channelId}`, { t: "update", id: messageId, rootId: null });
    return { id: ins.id, fresh: true };
  });
  return { status: "sent", runId: run.id, conversationId: channelId, messageId, url: ctx.href("c", channelId, "t", messageId) };
}

/** Prompt line for an automation run (who answers its confirmations). */
export function automationPromptLine(people: People, run: { kind?: string; source?: { label: string } | null; requested_by: string | null }) {
  if (run.kind !== "automation") return "";
  return automationLine(run.source ?? { label: "an automation" }, run.requested_by ? people.name(run.requested_by) ?? "The person who" : null);
}

/* ───────── AI team page ───────── */

type ChannelOut = OneModuleCalls["messaging.agent_channels"]["output"][number];
type Visible = _ChannelRow & { my: _MemberRow | null; agent_member: boolean; member_count: number };

/** Non-DM channels the caller can see (automation conversations excluded), with the agent's membership. */
async function visibleChannels(ctx: ModuleContext, agentId: string): Promise<Visible[]> {
  const me = ctx.principal.id;
  const rows = await ctx.db.tx((sql) => sql<Visible>`select c.*,
      (select to_jsonb(m) from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id and m.principal_id = ${me}) as my,
      exists (select 1 from one_messaging.channel_members a where a.workspace_id = c.workspace_id and a.channel_id = c.id and a.principal_id = ${agentId}) as agent_member,
      (select count(*)::int from one_messaging.channel_members n where n.workspace_id = c.workspace_id and n.channel_id = c.id) as member_count
    from one_messaging.channels c
    where c.workspace_id = ${ctx.workspace.id} and c.kind in ('public','private') and c.automation_agent_id is null and c.archived_at is null
    order by c.is_default desc, c.name`);
  return rows.filter((c) => _canReadRow(ctx, c, c.my));
}

export async function agentChannels(ctx: ModuleContext, input: { agentId: string }): Promise<ChannelOut[]> {
  ctx.requirePermission(P.use);
  agentOf(await People.load(ctx), input?.agentId);
  return (await visibleChannels(ctx, input.agentId)).map((c) => ({
    id: c.id, name: c.name ?? c.slug ?? "channel", kind: c.kind as "public" | "private", memberCount: c.member_count, member: c.agent_member, canManage: _canManageRow(ctx, c, c.my),
  }));
}

/**
 * Make the agent a member of exactly `channelIds` among the channels the caller can see. Channels the caller can't
 * see are never touched. Each channel that changes needs the caller to manage it (owner or messaging.channel.manage);
 * otherwise nothing changes and PermissionDeniedError is thrown. Audit + system line + live update per change.
 */
export async function setAgentChannels(ctx: ModuleContext, input: { agentId: string; channelIds: string[] }): Promise<{ added: string[]; removed: string[] }> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  const agent = agentOf(people, input?.agentId);
  const want = new Set((Array.isArray(input.channelIds) ? input.channelIds : []).filter(isId));
  const visible = await visibleChannels(ctx, agent.id);
  const add = visible.filter((c) => want.has(c.id) && !c.agent_member);
  const remove = visible.filter((c) => !want.has(c.id) && c.agent_member);
  if ([...add, ...remove].some((c) => !_canManageRow(ctx, c, c.my))) throw new PermissionDeniedError(P.manage);
  if (!add.length && !remove.length) return { added: [], removed: [] };
  const me = ctx.principal.id, ws = ctx.workspace.id;
  await ctx.db.tx(async (sql) => {
    for (const c of add) {
      await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, last_read_seq) values (${ws}, ${c.id}, ${agent.id}, ${c.last_seq}) on conflict do nothing`;
      await _systemLine(sql, ctx, c, `<@${me}> added <@${agent.id}>.`);
      await ctx.events.publish("messaging.member.joined", { channelId: c.id, principalId: agent.id });
    }
    for (const c of remove) {
      await sql`delete from one_messaging.channel_members where workspace_id = ${ws} and channel_id = ${c.id} and principal_id = ${agent.id}`;
      await _systemLine(sql, ctx, c, `<@${me}> removed <@${agent.id}>.`);
      await ctx.events.publish("messaging.member.left", { channelId: c.id, principalId: agent.id });
    }
    for (const c of [...add, ...remove]) {
      await _reindexChannel(sql, ctx, c.id, people);
      await ctx.realtime.publish(`messaging:channel:${c.id}`, { t: "channel" });
    }
    await ctx.realtime.publish(`messaging:me:${agent.id}`, { t: "sidebar" });
    await ctx.audit.log({ action: "messaging.agent.channels_set", targetType: "agent", targetId: agent.id, data: { added: add.map((c) => c.id), removed: remove.map((c) => c.id) } });
  });
  return { added: add.map((c) => c.id), removed: remove.map((c) => c.id) };
}

/** The agent's most recent runs in conversations the caller can read, newest first. */
export async function agentActivity(ctx: ModuleContext, input: { agentId: string; limit?: number }): Promise<AgentActivityItem[]> {
  ctx.requirePermission(P.use);
  const people = await People.load(ctx);
  const agent = agentOf(people, input?.agentId);
  const limit = Math.min(50, Math.max(1, Math.floor(Number(input.limit ?? 20)) || 20));
  const me = ctx.principal.id;
  // Over-fetch, then keep only what the caller may read (private channels and DMs they are not in stay hidden).
  const rows = await ctx.db.tx((sql) => sql<{ created_at: Date; status: string; steps: { tool: string }[]; requested_by: string | null; trigger_message_id: string; thread_root_id: string; channel: _ChannelRow; my: _MemberRow | null }>`
    select r.created_at, r.status, r.steps, r.requested_by, r.trigger_message_id, r.thread_root_id, to_jsonb(c) as channel,
      (select to_jsonb(m) from one_messaging.channel_members m where m.workspace_id = c.workspace_id and m.channel_id = c.id and m.principal_id = ${me}) as my
    from one_messaging.agent_runs r join one_messaging.channels c on c.id = r.channel_id and c.workspace_id = r.workspace_id
    where r.workspace_id = ${ctx.workspace.id} and r.agent_id = ${agent.id}
      -- A mention while AI is off is not something the agent did (and not a fault): left out of its activity (C11).
      and not (r.status = 'failed' and coalesce(r.error, '') like ${"%" + AI_COMING_TEXT})
    order by r.created_at desc limit ${limit * 3}`);
  const out: AgentActivityItem[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    const c = r.channel;
    if (!_canReadRow(ctx, c, r.my)) continue;
    const others = (c.dm_key ?? "").split(",").filter((id) => id && id !== agent.id).map((id) => people.name(id) ?? "Former member");
    const inThread = r.thread_root_id !== r.trigger_message_id || c.automation_agent_id;
    out.push({
      at: new Date(r.created_at).toISOString(),
      conversation: conversationLabel({ kind: c.kind, name: c.name, automation: !!c.automation_agent_id }, others),
      requestedBy: r.requested_by,
      status: activityStatus(r.status),
      tools: toolsUsed(r.steps),
      url: inThread ? ctx.href("c", c.id, "t", r.thread_root_id) : `${ctx.href("c", c.id)}?m=${r.trigger_message_id}`,
    });
  }
  return out;
}

export { AGENTS_MANAGE, noChatText };
