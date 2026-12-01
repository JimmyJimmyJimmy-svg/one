/**
 * Background work: link previews and agent replies. Jobs run as the workspace's Automations agent
 * (ctx.triggeredBy = the person who caused them).
 */
import "../augment";
import type { AgentRepliedPayload, AgentTool, AIMessage, ModuleContext } from "@one/contract";
import { AIGateClosedError, PermissionDeniedError } from "@one/contract";
import { extractUrls, parsePageMeta, plainText, snippet } from "../lib/text";
import { agentLoop, isReadTool, LATEST_MARK, scopeLine, systemPrompt, type AgentDeps, type LoopOutcome } from "../lib/agentloop";
import { answerStaysInPlace, approvalKey, needsApproval } from "../lib/approval";
import { contextBlock } from "../lib/automation";
import { runFailureText } from "../lib/failure";
import { AI_COMING_TEXT } from "@one/ui";
import { AGENTS_MANAGE, ChatError, P, People, _canReadRow, _channelRow, _membership, _messageRow, canApprove, noChatText, openDm, pausedText, postMessage } from "./service";
import { automationPromptLine } from "./automations";

/* ───────── link previews ───────── */

async function sha(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

export async function unfurlJob(ctx: ModuleContext, messageId: string) {
  const msg = await ctx.db.tx((sql) => _messageRow(sql, ctx, messageId)).catch(() => null);
  if (!msg || msg.deleted_at) return;
  const urls = extractUrls(msg.body, 3);
  const out: { url: string; title: string | null; description: string | null; siteName: string | null }[] = [];
  for (const url of urls) {
    const key = await sha(url);
    const [cached] = await ctx.db.tx((sql) => sql<{ title: string | null; description: string | null; site_name: string | null; ok: boolean }>`
      select title, description, site_name, ok from one_messaging.unfurl_cache where workspace_id = ${ctx.workspace.id} and url_hash = ${key} and fetched_at > now() - interval '1 day'`);
    let meta = cached ? { ok: cached.ok, title: cached.title, description: cached.description, siteName: cached.site_name } : null;
    if (!meta) {
      try {
        const res = await ctx.http.fetch(url, { maxBytes: 300_000, timeoutMs: 5000, headers: { accept: "text/html", "user-agent": "OneLinkPreview/1.0" } });
        const type = res.headers["content-type"] ?? "";
        if (res.status >= 200 && res.status < 300 && /html/i.test(type)) {
          const m = parsePageMeta(new TextDecoder().decode(res.body), res.url || url);
          meta = { ok: !!m.title, title: m.title, description: m.description, siteName: m.siteName ?? new URL(res.url || url).hostname };
        } else meta = { ok: false, title: null, description: null, siteName: null };
      } catch {
        meta = { ok: false, title: null, description: null, siteName: null };
      }
      const v = meta;
      await ctx.db.tx((sql) => sql`insert into one_messaging.unfurl_cache (workspace_id, url_hash, url, title, description, site_name, ok)
        values (${ctx.workspace.id}, ${key}, ${url}, ${v.title}, ${v.description}, ${v.siteName}, ${v.ok})
        on conflict (workspace_id, url_hash) do update set title = excluded.title, description = excluded.description, site_name = excluded.site_name, ok = excluded.ok, fetched_at = now()`);
    }
    if (meta.ok) out.push({ url, title: meta.title, description: meta.description, siteName: meta.siteName });
  }
  if (!out.length) return;
  await ctx.db.tx(async (sql) => {
    const u = await sql`update one_messaging.messages set unfurls = ${sql.json(out)} where workspace_id = ${ctx.workspace.id} and id = ${msg.id} and deleted_at is null and not unfurl_disabled returning 1`;
    if (u.length) await ctx.realtime.publish(`messaging:channel:${msg.channel_id}`, { t: "update", id: msg.id, rootId: msg.thread_root_id });
  });
}

/* ───────── agents ───────── */

const CONTEXT_MESSAGES = 20;
/** A model call + up to 4 tools take ~1 min; a run still 'running' after this lost its worker. */
const STALE_MINUTES = 9; // below core's 10-minute job lease, so core's retry always finds it reclaimable

interface RunRow {
  id: string; agent_id: string; requested_by: string | null; channel_id: string; trigger_message_id: string; thread_root_id: string;
  kind: "reply" | "automation"; correlation_id: string | null; source: { module: string; label: string; url?: string } | null; error: string | null;
  status: string; steps: { tool: string; ok: boolean; summary: string }[]; pending_tool: { tool: string; description: string; note?: string; input: unknown; transcript: AIMessage[] } | null;
}

async function updateRun(ctx: ModuleContext, runId: string, patch: { status?: string; steps?: RunRow["steps"]; pending?: RunRow["pending_tool"] | null; error?: string | null; reply?: string | null; done?: boolean }, replied?: { run: RunRow; text: string }) {
  await ctx.db.tx(async (sql) => {
    const [r] = await sql<{ channel_id: string; trigger_message_id: string; thread_root_id: string }>`update one_messaging.agent_runs set
        status = coalesce(${patch.status ?? null}, status),
        steps = coalesce(${patch.steps ? sql.json(patch.steps) : null}::jsonb, steps),
        pending_tool = case when ${patch.pending !== undefined} then ${patch.pending ? sql.json(patch.pending) : null}::jsonb else pending_tool end,
        error = case when ${patch.error !== undefined} then ${patch.error ?? null} else error end,
        reply_message_id = coalesce(${patch.reply ?? null}::uuid, reply_message_id),
        finished_at = case when ${!!patch.done} then now() else finished_at end
      where workspace_id = ${ctx.workspace.id} and id = ${runId} returning channel_id, trigger_message_id, thread_root_id`;
    if (r) await ctx.realtime.publish(`messaging:channel:${r.channel_id}`, { t: "update", id: r.trigger_message_id, rootId: r.thread_root_id === r.trigger_message_id ? null : r.thread_root_id });
    // Automation runs report back with the caller's correlation id (same transaction as the status it reports).
    const st = patch.status === "awaiting_confirmation" ? "waiting_confirmation" : patch.status === "done" || patch.status === "failed" ? patch.status : null;
    if (r && st && replied?.run.correlation_id) {
      const payload: AgentRepliedPayload = {
        runId, correlationId: replied.run.correlation_id, agentId: replied.run.agent_id, status: st,
        replyText: replied.text.slice(0, 2000), url: ctx.href("c", r.channel_id, "t", r.thread_root_id),
      };
      await ctx.events.publish("messaging.agent.replied", payload);
      await sql`update one_messaging.agent_runs set replied_status = ${st}, replied_at = now() where workspace_id = ${ctx.workspace.id} and id = ${runId}`;
    }
  });
}

export async function agentReplyJob(sys: ModuleContext, runId: string, confirmed?: boolean) {
  // Claim the run atomically: a duplicate delivery (or a double approval) finds nothing to claim and stops.
  const from = confirmed ? "confirmed" : "queued";
  // A run left 'running' by a worker that died (claimed over STALE_MINUTES ago) is claimed again by the retry, so
  // it still ends and still reports back (automation run logs wait for messaging.agent.replied).
  // An approved run takes its pending tool out in the same statement (at most once): a retry after a worker died
  // finds no approved input and fails plainly instead of running the change a second time. `old` has no lock: it
  // reads the statement snapshot (the row before this update); the update's own row lock + status check serialise claims.
  const [run] = await sys.db.tx((sql) => sql<RunRow & { approved: RunRow["pending_tool"] }>`with old as (
      select pending_tool from one_messaging.agent_runs where workspace_id = ${sys.workspace.id} and id = ${runId})
    update one_messaging.agent_runs set status = 'running', claimed_at = now(), pending_tool = case when ${!!confirmed} then null else pending_tool end
    where workspace_id = ${sys.workspace.id} and id = ${runId}
      and (status = ${from} or (status = 'running' and claimed_at < now() - ${`${STALE_MINUTES} minutes`}::interval))
    returning one_messaging.agent_runs.*, (select pending_tool from old) as approved`);
  if (!run) return;
  const fail = (error: string) => updateRun(sys, runId, { status: "failed", error, pending: null, done: true }, { run, text: error });
  if (confirmed && !run.approved) return fail("This approved change may already have run: check the record before asking again.");
  const agent = await sys.as(run.agent_id).catch(() => null);
  if (!agent) return fail("This agent is no longer available.");
  // v1.2.1: paused since the message was sent, or not allowed to use Chat (its allowed apps leave Chat out).
  // Claimed: from here every failure ends the run (a throw would leave it 'running' with no reply event).
  const people0 = await People.load(sys).catch(() => null);
  if (!people0) return fail("Something went wrong while replying.");
  const agentName = people0.name(run.agent_id) ?? "This agent";
  if (agent.principal.paused || people0.paused(run.agent_id)) return fail(pausedText(agentName));
  if (!agent.can(P.use)) return fail(noChatText(agentName));
  await updateRun(sys, runId, {});
  const replyIn = run.thread_root_id === run.trigger_message_id ? null : run.thread_root_id;
  const post = async (text: string, steps: RunRow["steps"]) => {
    const [channel, memberIds] = await agent.db.tx(async (sql) => [
      await _channelRow(sql, agent, run.channel_id),
      (await sql<{ principal_id: string }>`select principal_id from one_messaging.channel_members where workspace_id = ${agent.workspace.id} and channel_id = ${run.channel_id}`).map((x) => x.principal_id),
    ] as const);
    // tools ran on the requester's access; other readers here may have less. Such an answer goes to the
    // requester's direct conversation with the agent; the line under the ask says where (no data).
    if (channel && run.requested_by && !answerStaysInPlace({ usedTools: steps.some((x) => x.ok), channelKind: channel.kind, automationConversation: !!channel.automation_agent_id, memberIds, requester: run.requested_by, agentId: run.agent_id })) {
      const dm = await openDm(agent, [run.requested_by]);
      const where = channel.automation_agent_id ? "an automation" : channel.kind === "public" || channel.kind === "private" ? `#${channel.name}` : "a group conversation";
      const r = await postMessage(agent, { channelId: dm.id, body: `Answer to your request in ${where} (sent here because it uses what you can see):\n\n${text}`.slice(0, 7900), unfurl: false });
      return { id: r.message.id, privately: true };
    }
    const dmTop = channel && (channel.kind === "dm" || channel.kind === "group_dm") && run.thread_root_id === run.trigger_message_id && !(await isReply(agent, run.trigger_message_id));
    const r = await postMessage(agent, { channelId: run.channel_id, body: text.slice(0, 7900), threadRootId: dmTop ? null : run.thread_root_id, unfurl: false, agentRunId: run.id });
    return { id: r.message.id, privately: false };
  };
  try {
    // require() throws with the gate's real reason (plan / daily_limit), so the reply can say which.
    if (!(await agent.ai.isEnabled("messaging.agent_reply"))) {
      await agent.ai.require("messaging.agent_reply");
      throw new AIGateClosedError("messaging.agent_reply");
    }
    const people = people0;
    // automation runs (outside text) stop for approval before any change; with nobody answerable, before
    // any tool. The flag drives both the prompt's tool list and the loop's stop.
    const tools = agent.tools.list().filter((t) => !t.id.startsWith("messaging.")).map((t) => (!t.destructive && needsApproval(t, run, isReadTool) ? { ...t, destructive: true } : t));
    const deps: AgentDeps = {
      tools,
      approveWritesAfterResults: true,
      complete: async (system, messages) => (await agent.ai.complete({ feature: "messaging.agent_reply", system, messages, maxTokens: 800 })).text,
      runTool: async (id, input) => {
        // Capped to the requester's permissions; an automation with nobody answerable runs as the agent alone.
        const result = await agent.tools.run(id, input, run.requested_by ? { onBehalfOf: run.requested_by } : undefined);
        await agent.events.publish("messaging.agent.acted", { agentId: run.agent_id, runId, tool: id, ok: true });
        return result;
      },
    };
    let outcome: LoopOutcome;
    if (confirmed && run.approved) {
      const system = await buildSystem(agent, run, people, tools);
      outcome = await agentLoop(system, run.approved.transcript, deps, run.steps ?? [], { tool: run.approved.tool, input: run.approved.input });
    } else {
      const system = await buildSystem(agent, run, people, tools);
      outcome = await agentLoop(system, await transcriptFor(agent, run, people), deps);
    }
    if (outcome.kind === "confirm") {
      await updateRun(sys, runId, { status: "awaiting_confirmation", steps: outcome.steps, pending: outcome.pending }, { run, text: outcome.text });
      // An automation's requester isn't watching its Automations conversation: tell them where to approve.
      if (run.kind === "automation" && run.requested_by) {
        await sys.notify({ to: [run.requested_by], kind: "messaging.mention", title: `${agentName} needs your OK`, body: outcome.text.slice(0, 180),
          link: sys.href("c", run.channel_id, "t", run.thread_root_id), groupKey: `messaging:thread:${run.thread_root_id}` }).catch(() => undefined);
      }
      return;
    }
    const reply = await post(outcome.text, outcome.steps);
    // a private answer is not copied into the caller's run log (CRM automations, marketing sequences).
    const reported = reply.privately ? `${agentName} answered ${people.name(run.requested_by ?? "") ?? "the person who asked"} privately in Chat.` : outcome.text;
    await updateRun(sys, runId, { status: "done", steps: outcome.steps, pending: null, reply: reply.id, done: true }, { run, text: reported });
  } catch (e) {
    const msg = runFailureText(e, pausedText(agentName), AI_COMING_TEXT);
    await fail(msg);
    void replyIn;
  }
}

async function isReply(ctx: ModuleContext, messageId: string) {
  const m = await ctx.db.tx((sql) => _messageRow(sql, ctx, messageId)).catch(() => null);
  return !!m?.thread_root_id;
}

async function buildSystem(agent: ModuleContext, run: RunRow, people: People, tools: AgentTool[]) {
  // Read side by side (each is a round trip): channel, business name, the AI team page's context for this agent.
  const [channel, biz, context] = await Promise.all([
    agent.db.tx((sql) => _channelRow(sql, agent, run.channel_id)),
    agent.business().then((b) => b.name).catch(() => agent.workspace.name),
    agent.agents.context(run.agent_id).catch(() => null),
  ]);
  const where = !channel ? "a conversation" : channel.automation_agent_id ? "a thread in your Automations conversation" : channel.kind === "dm" || channel.kind === "group_dm" ? "a direct conversation" : `#${channel.name}`;
  return systemPrompt(people.get(run.agent_id), biz, where, tools, {
    context: contextBlock(context ? { instructions: context.instructions, notes: context.knowledge.notes } : null),
    automation: automationPromptLine(people, run),
    scope: context ? scopeLine(context.capabilitySummary, context.allowedModules) : "",
  });
}

/** Thread (or recent channel) messages the requester can read, as alternating model turns. */
async function transcriptFor(agent: ModuleContext, run: RunRow, people: People): Promise<AIMessage[]> {
  const rows = await agent.db.tx(async (sql) => {
    const trigger = await _messageRow(sql, agent, run.trigger_message_id);
    // Automation deliveries: only their own thread (other deliveries in the conversation are other requests).
    if (trigger.thread_root_id || run.thread_root_id !== run.trigger_message_id || run.kind === "automation") {
      const root = trigger.thread_root_id ?? run.thread_root_id;
      return sql<{ id: string; author_id: string; body: string; seq: string }>`select id, author_id, body, seq from one_messaging.messages where workspace_id = ${agent.workspace.id}
        and (id = ${root} or thread_root_id = ${root}) and deleted_at is null and seq <= ${trigger.seq} order by seq desc limit ${CONTEXT_MESSAGES}`;
    }
    return sql<{ id: string; author_id: string; body: string; seq: string }>`select id, author_id, body, seq from one_messaging.messages where workspace_id = ${agent.workspace.id}
      and channel_id = ${run.channel_id} and (thread_root_id is null or also_in_channel) and deleted_at is null and kind <> 'system' and seq <= ${trigger.seq} order by seq desc limit ${CONTEXT_MESSAGES}`;
  });
  // The trigger stays even with an empty body (a file on its own), so the marker below never lands on an older ask.
  const lines = rows.reverse().filter((r) => r.body.trim() || r.id === run.trigger_message_id);
  const out: AIMessage[] = [];
  for (const r of lines) {
    const mine = r.author_id === run.agent_id;
    const body = r.body.trim() ? plainText(r.body, (id) => people.name(id)) : "(shared a file)";
    const said = `${people.name(r.author_id) ?? "Someone"}: ${body}`;
    // Mark the trigger so older requests in the channel read as background, not as asks.
    const text = mine ? body : r.id === run.trigger_message_id && lines.length > 1 ? LATEST_MARK + said : said;
    const role = mine ? "assistant" : "user";
    const prev = out[out.length - 1];
    if (prev && prev.role === role) prev.content += `\n${text}`;
    else out.push({ role, content: text });
  }
  if (!out.length || out[0]!.role !== "user") out.unshift({ role: "user", content: "(conversation start)" });
  if (out[out.length - 1]!.role !== "user") out.push({ role: "user", content: "(please reply to the conversation above)" });
  return out;
}

/** Requester answers a confirmation request. Approve -> the job continues with the tool; decline -> run ends. */
export async function confirmRun(ctx: ModuleContext, runId: string, approve: boolean, key?: string) {
  // Loaded before the tx, never inside it (pool deadlock, see service.ensureDefaults).
  const who = approve ? "" : (await People.load(ctx)).name(ctx.principal.id) ?? "A person";
  await ctx.db.tx(async (sql) => {
    const [run] = await sql<RunRow>`select * from one_messaging.agent_runs where workspace_id = ${ctx.workspace.id} and id = ${runId} for update`;
    if (!run || !canApprove(ctx, run.requested_by)) throw new PermissionDeniedError(run && !run.requested_by ? AGENTS_MANAGE : "messaging.agent.invoke");
    if (!run.requested_by) {
      // Nobody was answerable: the approver must be able to read the conversation; the run is then capped to them.
      const c = await _channelRow(sql, ctx, run.channel_id);
      if (!c || !_canReadRow(ctx, c, await _membership(sql, ctx, c.id))) throw new PermissionDeniedError(AGENTS_MANAGE);
    }
    if (run.status !== "awaiting_confirmation") return;
    // approve exactly the input the card showed (its key); the stored input is what runs.
    if (approve && (!run.pending_tool || key !== (await approvalKey(run.pending_tool.tool, run.pending_tool.input)))) {
      throw new ChatError(409, "This request changed since you opened it. Reload to see what you are approving.");
    }
    if (approve) {
      await sql`update one_messaging.agent_runs set status = 'confirmed', requested_by = coalesce(requested_by, ${ctx.principal.id}) where workspace_id = ${ctx.workspace.id} and id = ${run.id}`;
      await ctx.audit.log({ action: "messaging.agent.confirmed", targetType: "agent_run", targetId: run.id, data: { tool: run.pending_tool?.tool ?? null } });
      await ctx.jobs.enqueue("messaging.agent_reply", { runId, confirmed: true }, { maxAttempts: 2, key: runId });
    } else {
      await sql`update one_messaging.agent_runs set status = 'done', pending_tool = null, error = 'Cancelled.', finished_at = now() where workspace_id = ${ctx.workspace.id} and id = ${run.id}`;
      if (run.correlation_id) {
        const payload: AgentRepliedPayload = { runId: run.id, correlationId: run.correlation_id, agentId: run.agent_id, status: "done", replyText: `${who} cancelled the change. Nothing was changed.`, url: ctx.href("c", run.channel_id, "t", run.thread_root_id) };
        await ctx.events.publish("messaging.agent.replied", payload);
        await sql`update one_messaging.agent_runs set replied_status = 'done', replied_at = now() where workspace_id = ${ctx.workspace.id} and id = ${run.id}`;
      }
      await ctx.audit.log({ action: "messaging.agent.declined", targetType: "agent_run", targetId: run.id, data: { tool: run.pending_tool?.tool ?? null } });
    }
    await ctx.realtime.publish(`messaging:channel:${run.channel_id}`, { t: "update", id: run.trigger_message_id, rootId: run.thread_root_id === run.trigger_message_id ? null : run.thread_root_id });
  });
}

/** "Catch me up": summary of unread (or recent) messages. AI-gated; nothing stored. */
export async function catchUp(ctx: ModuleContext, channelId: string, rootId?: string): Promise<string> {
  await ctx.ai.require("messaging.catch_up");
  const people = await People.load(ctx);
  const { messagesPage, thread } = await import("./service");
  let lines: string[];
  if (rootId) {
    const t = await thread(ctx, rootId);
    lines = [t.root, ...t.replies].filter((m) => !m.deletedAt && m.kind !== "system").map((m) => `${m.author.name}: ${plainText(m.body, (id) => people.name(id))}`);
  } else {
    const page = await messagesPage(ctx, channelId, { limit: 80 });
    const unread = page.messages.filter((m) => m.seq > page.channel.lastReadSeq);
    lines = (unread.length >= 3 ? unread : page.messages).filter((m) => !m.deletedAt && m.kind !== "system").map((m) => `${m.author.name}: ${plainText(m.body, (id) => people.name(id))}${m.replyCount ? ` [${m.replyCount} replies]` : ""}`);
  }
  if (!lines.length) return "Nothing to catch up on.";
  const r = await ctx.ai.complete({
    feature: "messaging.catch_up",
    system: "Summarize this team chat for someone who was away. 3-6 short bullet points, each line starting with \"- \": decisions, open questions, who is waiting on whom. Use names. Plain sentences: no headings, no tables. No preamble.",
    messages: [{ role: "user", content: lines.join("\n").slice(-24_000) }],
    maxTokens: 500,
  });
  return r.text.trim();
}
