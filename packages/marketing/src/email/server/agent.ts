/**
 * "Message an agent" on sequences (contract 1.2.1, owner item A). When someone starts a sequence that has the action,
 * a log row is written in the enrollment's transaction and job "marketing.agent.message" sends it through
 * ctx.modules.call("messaging.message_agent") after commit (the agent's work runs later in Chat, never inside our tx).
 * messaging.agent.replied attaches the agent's answer to the row with the same correlationId (= row id).
 * AI off / Chat off / agent paused are recorded results, not errors; the emails of the sequence are unaffected.
 */
import type { AgentRepliedPayload, MessageAgentResult, ModuleContext, OneEvent, Sql } from "@one/contract";
import { agentCallOutcome, finalAgentText, parseAgentAction, renderAgentMessage, type AgentAction } from "../../domain/agent.ts";
import { PERM } from "../../shared/types.ts";
import { badRequest, notFound } from "../../shared/http.ts";
import { consentLabel, crmMarkOf } from "../lib/util.ts";

export type EnrollHow = "trigger" | "manual" | "review";

const isAgent = (m: { principal: { kind: string; system?: boolean } }) => m.principal.kind === "agent" && !m.principal.system;

/** Agents a sequence can message (AI team, not the built-in system agent), for the picker. */
export async function agentOptions(ctx: ModuleContext) {
  const members = await ctx.members().catch(() => []);
  return members.filter(isAgent).map((m) => ({ value: m.principal.id, label: m.principal.name, paused: !!(m.principal as { paused?: boolean }).paused }));
}

/** PUT sequences/<id>/agent {agentId, message} | {action: null}: set or remove the action. Editor becomes requestedBy. */
export async function setAgentAction(ctx: ModuleContext, id: string, body: Record<string, unknown>) {
  ctx.requirePermission(PERM.email);
  const input = "action" in body ? body.action : body.agentId === null || body.agentId === "" ? null : body;
  const p = parseAgentAction(input);
  if (!p.ok) throw badRequest(p.errors[0]!, { errors: p.errors });
  if (p.action) {
    const m = (await ctx.members()).find((x) => x.principal.id === p.action!.agentId);
    if (!m || !isAgent(m)) throw badRequest("Choose an agent from your AI team.", { field: "agentId" });
  }
  const action = p.action;
  return ctx.db.tx(async (sql) => {
    const [s] = await sql<{ id: string }>`update one_marketing.sequences
      set agent_action = ${action ? sql.json(action as never) : null}, agent_action_by = ${action ? ctx.principal.id : null}, updated_at = now()
      where id = ${id} returning id`;
    if (!s) throw notFound("Sequence not found.");
    await ctx.audit.log({ action: action ? "marketing.sequence.agent_action_saved" : "marketing.sequence.agent_action_removed", targetType: "sequence", targetId: id, data: action ? { agentId: action.agentId } : {} });
    return { agentAction: action };
  });
}

/** Last messages of a sequence's action, newest first (sequence screen): a select for use inside one statement. */
export function agentLogSelect(sql: Sql, sequenceId: string, limit = 20) {
  return sql`select m.id, m.agent_name, m.text, m.status, m.status_message, m.url, m.reply_status, m.reply_text, m.reply_url,
      m.replied_at, m.created_at, m.contact_id, c.email
    from one_marketing.agent_messages m left join one_marketing.contacts c on c.id = m.contact_id
    where m.sequence_id = ${sequenceId} order by m.created_at desc limit ${limit}`;
}
export interface AgentLogRow {
  id: string; agent_name: string; text: string; status: string; status_message: string | null; url: string | null;
  reply_status: string | null; reply_text: string | null; reply_url: string | null; replied_at: string | null; created_at: string; contact_id: string | null; email: string | null;
}

function triggerLine(trigger: { type?: string; formId?: string; segmentId?: string; stage?: string }, names: { form?: string | null; segment?: string | null }, how: EnrollHow): string {
  if (how === "manual") return "Added to the sequence by hand";
  const later = how === "review" ? " (started later from the list of items that arrived while Marketing was off)" : "";
  switch (trigger.type) {
    case "form": return `Filled in the form "${names.form ?? "a form"}"${later}`;
    case "segment_join": return `Was added to the list "${names.segment ?? "a list"}"${later}`;
    case "crm_stage": return `Their deal reached "${trigger.stage ?? "a stage"}"${later}`;
    default: return `Added to the sequence${later}`;
  }
}

/**
 * After a new enrollment (inside its tx): if the sequence has the action, write the log row and queue the send.
 * One statement reads the action, the person and the trigger's names (so a sequence without the action costs one
 * round trip and nothing else).
 */
export async function queueAgentMessage(sql: Sql, ctx: ModuleContext, seq: { id: string; name: string }, enrollmentId: string, contactId: string, how: EnrollHow) {
  const [r] = await sql<{ agent_action: AgentAction | null; agent_action_by: string | null; trigger: Record<string, string>; form_name: string | null; segment_name: string | null;
    email: string; name: string | null; consent: string; consent_source: string | null; tags: string[] }>`
    select s.agent_action, s.agent_action_by, s.trigger,
      (select f.name from one_marketing.forms f where f.id::text = s.trigger->>'formId') form_name,
      (select g.name from one_marketing.segments g where g.id::text = s.trigger->>'segmentId') segment_name,
      c.email, c.name, c.consent, c.consent_source, c.tags
    from one_marketing.sequences s join one_marketing.contacts c on c.id = ${contactId}
    where s.id = ${seq.id} and s.agent_action is not null`;
  if (!r?.agent_action) return null;
  const a = r.agent_action;
  // No members lookup here (it would hold a second pool connection inside this tx): the job checks the agent and the
  // requester outside any transaction. Form values are made inert so they can't become chat mentions.
  const text = finalAgentText(renderAgentMessage(a.message, {
    contact: { name: inert(r.name), email: r.email, permission: consentLabel(r.consent, crmMarkOf(r)).label, tags: (r.tags ?? []).map((t) => inert(t)!), link: absolute(ctx, ctx.href("email", "audience", "contacts", contactId)) },
    sequence: { name: seq.name },
    trigger: triggerLine(r.trigger ?? {}, { form: r.form_name, segment: r.segment_name }, how),
  }));
  const id = crypto.randomUUID();
  await sql`insert into one_marketing.agent_messages (id, workspace_id, sequence_id, enrollment_id, contact_id, correlation_id, agent_id, agent_name, text, requested_by, status, status_message)
    values (${id}, ${ctx.workspace.id}, ${seq.id}, ${enrollmentId}, ${contactId}, ${id}, ${a.agentId}, ${"Agent"}, ${text ?? a.message}, ${r.agent_action_by},
      ${text ? "pending" : "failed"}, ${text ? null : "Not sent: the message was empty after filling in the fields"})
    on conflict do nothing`;
  if (text) await ctx.jobs.enqueue("marketing.agent.message", { id }, { key: `agentmsg:${id}` });
  return id;
}

/** Values from web forms: keep them from turning into chat mentions (<@id>, <#channel>). */
const inert = (v: string | null): string | null => (v == null ? v : v.replace(/<([@#!])/g, "<\u200b$1"));

const RETRY_MINUTES = [1, 5];

/** Links in the message are for the agent and for people opening the thread: make them absolute when core knows the origin. */
function absolute(ctx: ModuleContext, path: string): string {
  const origin = (process.env.ONE_APP_URL || "").replace(/\/$/, "");
  return origin && path.startsWith("/") ? origin + path : path;
}

/**
 * Job "marketing.agent.message": deliver one queued message. Expected outcomes are recorded on the row; an unexpected
 * error is retried twice (1 and 5 minutes later, Chat dedupes by correlationId) before it is recorded as failed.
 */
export async function runAgentMessage(ctx: ModuleContext, p: { id: string; attempt?: number }) {
  const sys = await ctx.elevate("message an agent for a sequence");
  const attempt = Math.max(1, Number(p.attempt ?? 1) || 1);
  const [m] = await sys.db.tx((sql) => sql<{ id: string; sequence_id: string; contact_id: string | null; agent_id: string; text: string; requested_by: string | null; status: string; seq_name: string }>`
    select m.id, m.sequence_id, m.contact_id, m.agent_id, m.text, m.requested_by, m.status, s.name seq_name
    from one_marketing.agent_messages m join one_marketing.sequences s on s.id = m.sequence_id where m.id = ${p.id}`);
  if (!m || m.status !== "pending") return;
  const record = async (o: { status: string; message: string; url: string | null }, agentName?: string) => {
    await sys.db.tx((sql) => sql`update one_marketing.agent_messages set status = ${o.status}, status_message = ${o.message}, url = ${o.url},
      agent_name = coalesce(${agentName ?? null}, agent_name) where id = ${m.id} and status = 'pending'`);
    await sys.realtime.publish(`marketing:sequence:${m.sequence_id}`, { id: m.id, t: "agent" }).catch(() => undefined);
  };
  const members = await sys.members();
  const agent = members.find((x) => x.principal.id === m.agent_id && isAgent(x))?.principal;
  if (!agent) return record({ status: "failed", message: "Not sent: the agent is no longer on the AI team", url: null });
  // requestedBy = the person who last saved the action, while they are still a member. Messaging asks them to confirm
  // and caps the run at their permissions; null (they left) = the agent asks in the thread and waits (contract 1.2.1).
  const requestedBy = m.requested_by && members.some((x) => x.principal.id === m.requested_by && x.principal.kind === "user") ? m.requested_by : null;
  let result: MessageAgentResult | null = null, err: unknown = null;
  if (!sys.modules.isActive("messaging")) err = { code: "MODULE_INACTIVE" };
  else {
    try {
      result = await sys.modules.call("messaging.message_agent", {
        agentId: m.agent_id, text: m.text,
        card: m.contact_id ? { module: "marketing", entity: "contact", id: m.contact_id } : undefined,
        requestedBy,
        correlationId: m.id,
        source: { module: "marketing", label: `Sequence "${m.seq_name.slice(0, 120)}"`, url: sys.href("email", "sequences", m.sequence_id) },
      });
    } catch (e) { err = e; }
  }
  const o = agentCallOutcome(result, err, agent.name);
  // Retry only errors without a known code (timeouts, restarts); "no access" and the like are final.
  if (o.status === "failed" && err && !(err as { code?: string }).code && attempt <= RETRY_MINUTES.length) {
    const min = RETRY_MINUTES[attempt - 1]!;
    await sys.jobs.enqueue("marketing.agent.message", { id: m.id, attempt: attempt + 1 }, { key: `agentmsg:${m.id}:${attempt + 1}`, runAt: new Date(Date.now() + min * 60_000) });
    return;
  }
  await record(o, agent.name);
}

/** messaging.agent.replied: attach the answer to the log row with the same correlationId. */
export async function onAgentReplied(ev: OneEvent<"messaging.agent.replied">, ctx: ModuleContext) {
  const p = ev.payload as AgentRepliedPayload;
  if (!p?.correlationId || !p.agentId || !/^[0-9a-f-]{36}$/i.test(p.correlationId)) return;
  const sys = await ctx.elevate("agent reply for a sequence");
  const rows = await sys.db.tx((sql) => sql<{ sequence_id: string }>`update one_marketing.agent_messages
    set reply_status = ${p.status}, reply_text = ${String(p.replyText ?? "").slice(0, 2000)}, reply_url = ${p.url ?? null}, replied_at = now()
    where correlation_id = ${p.correlationId} and agent_id = ${p.agentId}
      and reply_status is distinct from 'done' returning sequence_id`);
  if (rows[0]) await sys.realtime.publish(`marketing:sequence:${rows[0].sequence_id}`, { t: "agent" }).catch(() => undefined);
}
