/** Automation CRUD + runner (event subscription handler). Evaluation is the pure domain engine. */
import type { AgentRepliedPayload, EntityRef, EventType, Membership, MessageAgentResult, ModuleContext, OneEvent, Sql } from "@one/contract";
import {
  agentCallOutcome, agentCorrelationId, evaluate, finalAgentText, renderTemplate, resolveDueAt, validateAutomation,
  type Action, type Automation, type Condition, type Trigger, IMPORTABLE_TRIGGERS,
} from "../domain/index.ts";
import { AUTOMATION_TRIGGERS } from "./events.ts";
import { moveDealTo, logActivity } from "./deals.ts";
import { badRequest, notFound, optUuid, str, uuid } from "./http.ts";
import { aiState, canSee, P } from "./perm.ts";
import type { AiState } from "../ui/ai-note.tsx";
import { enroll } from "./outreach.ts";
import { isFromReplay, isReplayed, recordOfflineItem } from "./offline.ts";
import { contactName, type Row } from "./records.ts";

const TRIGGER_EVENTS = new Set<string>(AUTOMATION_TRIGGERS.map((t) => t.event));

const toAutomation = (r: Row): Automation => ({ id: r.id, name: r.name, enabled: r.enabled, trigger: r.trigger, conditions: r.conditions ?? [], actions: r.actions ?? [], runAs: r.run_as });

export async function listAutomations(ctx: ModuleContext) {
  ctx.requirePermission(P.view);
  return ctx.db.tx((sql) => sql<Row>`select a.*,
      (select count(*)::int from one_crm.automation_runs r where r.automation_id = a.id and r.status = 'succeeded') as succeeded,
      (select count(*)::int from one_crm.automation_runs r where r.automation_id = a.id and r.status = 'failed') as failed,
      (select max(ran_at) from one_crm.automation_runs r where r.automation_id = a.id) as last_run_at
    from one_crm.automations a order by a.created_at desc` as unknown as Promise<Row[]>);
}

export async function getAutomation(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.view);
  // Message and reply text is filled from records and other apps: only people who manage automations see it.
  const showAgent = ctx.can(P.automations);
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`select * from one_crm.automations where id = ${id}`;
    if (!a) throw notFound("Automation not found.");
    const runs = await sql<Row>`select r.*, ${showAgent
      ? sql`coalesce((select json_agg(m order by m.created_at) from one_crm.automation_agent_messages m where m.run_id = r.id), '[]')`
      : sql`'[]'::json`} as agent_messages
      from one_crm.automation_runs r where r.automation_id = ${id} order by r.ran_at desc limit 50`;
    return { automation: a, runs };
  });
}

export async function saveAutomation(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.automations);
  const name = str(b.name, "Name", 120);
  const trigger = (b.trigger ?? {}) as Trigger;
  if (!trigger.event || !TRIGGER_EVENTS.has(trigger.event)) throw badRequest("Choose what starts this automation.");
  const conditions = (Array.isArray(b.conditions) ? b.conditions : []) as Condition[];
  const actions = (Array.isArray(b.actions) ? b.actions : []) as Action[];
  if (conditions.length > 10 || actions.length > 10) throw badRequest("Up to 10 conditions and 10 actions.");
  const clean = { trigger: { event: trigger.event, filter: trigger.filter && typeof trigger.filter === "object" ? trigger.filter : undefined, ...(trigger.includeImported === true && IMPORTABLE_TRIGGERS.has(trigger.event) ? { includeImported: true } : {}) }, conditions, actions };
  const errs = validateAutomation(clean);
  if (errs.length) throw badRequest(errs.join("; "));
  const runAs = optUuid(b.runAs, "runAs");
  if (runAs) {
    const members = await ctx.members();
    const m = members.find((x) => x.principal.id === runAs);
    if (!m || m.principal.kind !== "agent") throw badRequest("Automations can run as an assistant (agent) only.");
  }
  const agentIds = [...new Set(actions.filter((x) => x.type === "message_agent").map((x) => String(x.agentId)))];
  if (agentIds.length) {
    const members = await ctx.members();
    for (const aid of agentIds) {
      const m = members.find((x) => x.principal.id === aid);
      if (!m || m.principal.kind !== "agent" || m.principal.system) throw badRequest("Choose an agent from your AI team.");
    }
  }
  const id = optUuid(b.id, "id");
  const enabled = b.enabled === true;
  const editor = ctx.principal.id;
  return ctx.db.tx(async (sql) => {
    const [a] = id
      ? await sql<Row>`update one_crm.automations set name = ${name}, trigger = ${sql.json(clean.trigger) as any}, conditions = ${sql.json(conditions) as any}, actions = ${sql.json(actions) as any}, run_as = ${runAs}, enabled = ${enabled}, updated_by = ${editor}, updated_at = now() where id = ${id} returning *`
      : await sql<Row>`insert into one_crm.automations (workspace_id, name, trigger, conditions, actions, run_as, enabled, updated_by) values (one.current_workspace_id(), ${name}, ${sql.json(clean.trigger) as any}, ${sql.json(conditions) as any}, ${sql.json(actions) as any}, ${runAs}, ${enabled}, ${editor}) returning *`;
    if (!a) throw notFound("Automation not found.");
    await ctx.audit.log({ action: "crm.automation.saved", targetType: "automation", targetId: a.id, data: { enabled } });
    return a;
  });
}

export async function toggleAutomation(ctx: ModuleContext, id: string, enabled: boolean) {
  uuid(id, "id");
  ctx.requirePermission(P.automations);
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`update one_crm.automations set enabled = ${enabled}, updated_at = now() where id = ${id} returning *`;
    if (!a) throw notFound("Automation not found.");
    await ctx.audit.log({ action: enabled ? "crm.automation.enabled" : "crm.automation.disabled", targetType: "automation", targetId: id });
    return a;
  });
}

export async function deleteAutomation(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.automations);
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`delete from one_crm.automations where id = ${id} returning id`;
    if (!a) throw notFound("Automation not found.");
    await ctx.audit.log({ action: "crm.automation.deleted", targetType: "automation", targetId: id });
    return { ok: true };
  });
}

// ── Runner ──────────────────────────────────────────────────────────────────────────────────────

/** ctx whose event publishes carry `depth` so chained automations hit the loop guard. */
function withDepth(ctx: ModuleContext, depth: number): ModuleContext {
  const c = Object.create(ctx) as ModuleContext;
  Object.defineProperty(c, "events", { value: { publish: (type: EventType, payload: any) => ctx.events.publish(type, { ...payload, depth }) } });
  return c;
}

async function loadContext(sql: Sql, payload: Record<string, any>) {
  const out: Record<string, unknown> = { event: payload };
  let contactId: string | null = payload.contactId ?? payload.primaryContactId ?? null;
  if (payload.dealId) {
    const [d] = await sql<Row>`select d.*, s.name as stage_name, s.kind as stage_kind, p.name as pipeline_name from one_crm.deals d join one_crm.stages s on s.id = d.stage_id join one_crm.pipelines p on p.id = d.pipeline_id where d.id = ${payload.dealId}`;
    if (d) {
      out.deal = { ...d, amount: d.amount_cents == null ? null : Number(d.amount_cents) / 100, amount_cents: d.amount_cents == null ? null : Number(d.amount_cents) };
      contactId = contactId ?? d.primary_contact_id;
      if (d.company_id) out.company = (await sql<Row>`select * from one_crm.companies where id = ${d.company_id}`)[0];
    }
  }
  if (contactId) {
    const [c] = await sql<Row>`select * from one_crm.contacts where id = ${contactId}`;
    if (c) { out.contact = c; if (!out.company && c.company_id) out.company = (await sql<Row>`select * from one_crm.companies where id = ${c.company_id}`)[0]; }
  }
  return out;
}

/** Subscription handler for every trigger event. Idempotent per (automation, event id). */
export async function runAutomationsFor(ev: OneEvent, ctx: ModuleContext) {
  // App-off adjudication: no automatic actions for work that arrived while CRM was off (listed for review instead).
  if (isReplayed(ev) || isFromReplay(ev.payload)) {
    const [has] = await ctx.db.tx((sql) => sql<Row>`select 1 from one_crm.automations where enabled and trigger->>'event' = ${ev.type} limit 1`);
    if (has) await recordOfflineItem(ctx, ev, { summary: `Automations not run for: ${AUTOMATION_TRIGGERS.find((t) => t.event === ev.type)?.label ?? ev.type}`, contactId: (ev.payload as any).contactId ?? (ev.payload as any).primaryContactId ?? null, dealId: (ev.payload as any).dealId ?? null, skippedActions: true });
    return;
  }
  const sys = await ctx.elevate("automations");
  const depth = Number((ev.payload as Record<string, unknown>).depth ?? 0) || 0;
  const rules = await sys.db.tx((sql) => sql<Row>`select * from one_crm.automations where enabled and trigger->>'event' = ${ev.type} order by id`);
  // What "Message an agent" needs is read before any run transaction (no core calls inside an open transaction).
  const agentRules = rules.filter((r) => (r.actions ?? []).some((x: Action) => x.type === "message_agent"));
  const pre: AgentPrefetch | null = agentRules.length ? await prefetchAgents(sys, agentRules) : null;
  for (const r of rules) {
    const a = toAutomation(r);
    let acting: ModuleContext = sys;
    try { if (a.runAs) acting = await sys.as(a.runAs); } catch { acting = sys; a.runAs = null; }
    const actingId = a.runAs ?? sys.principal.id;
    let pending: AgentSend[] = [];
    try {
      // AI gate read once, before the run transaction (no core calls inside an open transaction).
      const ai = new Map<string, AiState>();
      if (a.actions.some((act) => act.type === "ask_assistant")) ai.set("crm.automation_ai_action", await aiState(acting, "crm.automation_ai_action"));
      await acting.db.tx(async (sql) => {
        const context = await loadContext(sql, ev.payload as Record<string, any>);
        const plan = evaluate({ ...a, runAs: actingId }, { id: ev.id, type: ev.type, payload: ev.payload as Record<string, unknown>, depth, source: ev.source ?? null }, {
          context, alreadyRan: () => false, can: (_p, perm) => acting.can(perm as any), aiOpen: (f) => ai.get(f) === "on", aiLimit: (f) => ai.get(f) === "daily_limit",
        });
        if (!plan.record) return;
        const [claimed] = await sql<Row>`insert into one_crm.automation_runs (workspace_id, automation_id, event_id, depth, status, detail)
          values (one.current_workspace_id(), ${a.id}, ${ev.id}, ${depth}, ${plan.record.status}, ${sql.json({ reason: plan.record.reason ?? null }) as any})
          on conflict (workspace_id, automation_id, event_id) do nothing returning id`;
        if (!claimed) {
          // Delivered again: hand Chat any message this run recorded but never sent (Chat drops repeats by correlationId).
          if (pre) pending = (await sql<Row>`select m.* from one_crm.automation_agent_messages m join one_crm.automation_runs r on r.id = m.run_id
              where r.automation_id = ${a.id} and r.event_id = ${ev.id} and m.status = 'pending'`).map((m) => fromRow(m, a));
          return;
        }
        if (plan.record.status !== "succeeded") return;
        const child = withDepth(acting, plan.childDepth);
        const done: string[] = [];
        const run: RunInfo = { id: claimed.id, requestedBy: pre?.requester.get(a.id) ?? null, sent: 0, outbox: [], pre };
        for (const act of plan.actions) done.push(await execute(child, sql, act, context, a, run));
        await sql`update one_crm.automation_runs set detail = ${sql.json({ actions: done }) as any} where id = ${claimed.id}`;
        await acting.audit.log({ action: "crm.automation.ran", targetType: "automation", targetId: a.id, data: { eventId: ev.id, actions: done.length } });
        pending = run.outbox;
      });
    } catch (err) {
      pending = []; // the run's message rows rolled back with it: nothing to send
      const reason = String((err as Error)?.message ?? err).slice(0, 300);
      await sys.db.tx((sql) => sql`insert into one_crm.automation_runs (workspace_id, automation_id, event_id, depth, status, detail)
        values (one.current_workspace_id(), ${a.id}, ${ev.id}, ${depth}, 'failed', ${sql.json({ reason }) as any})
        on conflict (workspace_id, automation_id, event_id) do update set status = 'failed', detail = excluded.detail`).catch(() => undefined);
    }
    // Sent right after this rule's run committed (never inside it): the agent's work runs later in Chat.
    if (pending.length) await sendAgentMessages(sys, pending);
  }
}

interface AgentPrefetch {
  members: Membership[];
  /** automation id -> the person answerable for it (last editor, if still a user member) */
  requester: Map<string, string | null>;
  /** requester id -> their context, to check they may see the trigger record */
  requesterCtx: Map<string, ModuleContext>;
  business: { name: string; from: string };
}

async function prefetchAgents(sys: ModuleContext, rules: Row[]): Promise<AgentPrefetch> {
  const [members, business] = await Promise.all([sys.members(), sys.business()]);
  const users = new Set(members.filter((m) => m.principal.kind === "user").map((m) => m.principal.id));
  const requester = new Map<string, string | null>();
  for (const r of rules) { const id = r.updated_by ?? r.created_by ?? null; requester.set(r.id, id && users.has(id) ? id : null); }
  const requesterCtx = new Map<string, ModuleContext>();
  for (const id of new Set([...requester.values()].filter((x): x is string => !!x))) {
    try { requesterCtx.set(id, await sys.as(id)); } catch { /* left out: treated as unable to see records */ }
  }
  return { members, requester, requesterCtx, business: { name: business.name, from: business.defaultFromName ?? business.name } };
}

/**
 * Merge values may come from web forms: keep them from turning into chat mentions (<@id>, <#channel>), and keep each one
 * a single short line so a form field can't pass for extra paragraphs of instructions. Write tools ask a person anyway.
 */
const inert = (v: unknown): unknown => typeof v === "string" ? v.replace(/<([@#!])/g, "<\u200b$1").replace(/\s+/g, " ").trim().slice(0, 200) : v;
function agentMergeData(context: Record<string, any>, pre: AgentPrefetch): Record<string, unknown> {
  const c = context.contact as Row | undefined, co = context.company as Row | undefined, d = context.deal as Row | undefined;
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, inert(v)]));
  return {
    workspace: clean({ name: pre.business.name }), sender: clean({ name: pre.business.from }),
    ...(c ? { contact: clean({ first_name: c.first_name, last_name: c.last_name, full_name: contactName(c), email: c.email, phone: c.phone, title: c.title }) } : {}),
    ...(co ? { company: clean({ name: co.name, domain: co.domain, website: co.website }) } : {}),
    ...(d ? { deal: clean({ title: d.title, amount: d.amount_cents == null ? null : `${(Number(d.amount_cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} ${d.currency}`, expected_close_on: d.expected_close_on }) } : {}),
  };
}

const fromRow = (m: Row, a: Automation): AgentSend => ({
  rowId: m.id, agentId: m.agent_id, agentName: m.agent_name, text: m.text, card: m.card ?? undefined, requestedBy: m.requested_by ?? null,
  correlationId: m.correlation_id, automationId: a.id, automationName: a.name,
});

interface RunInfo { id: string; requestedBy: string | null; sent: number; outbox: AgentSend[]; pre: AgentPrefetch | null }
interface AgentSend { rowId: string; agentId: string; agentName: string; text: string; card?: EntityRef; requestedBy: string | null; correlationId: string; automationId: string; automationName: string }

async function sendAgentMessages(sys: ModuleContext, items: AgentSend[]) {
  // Each message records its own outcome; a failure here leaves it "pending" for the next delivery of the event.
  const chatOn = sys.modules.isActive("messaging");
  for (const it of items) {
    let result: MessageAgentResult | null = null, err: unknown = null;
    if (!chatOn) err = { code: "MODULE_INACTIVE" };
    else {
      try {
        result = await sys.modules.call("messaging.message_agent", {
          agentId: it.agentId, text: it.text, card: it.card,
          requestedBy: it.requestedBy,
          correlationId: it.correlationId,
          source: { module: "crm", label: `Automation "${it.automationName}"`, url: sys.href("automations", it.automationId) },
        });
      } catch (e) { err = e; }
    }
    const o = agentCallOutcome(result, err, it.agentName);
    try {
      await sys.db.tx((sql) => sql`update one_crm.automation_agent_messages set status = ${o.status}, status_message = ${o.message}, url = ${o.url} where id = ${it.rowId}`);
    } catch { /* the run log shows "pending"; the message itself was handled by Chat */ }
  }
}

/** messaging.agent.replied: attach the agent's answer to the run-log line with the same correlationId. */
export async function onAgentReplied(ev: OneEvent<"messaging.agent.replied">, ctx: ModuleContext) {
  const p = ev.payload as AgentRepliedPayload;
  if (!p?.correlationId || !p.agentId) return;
  const sys = await ctx.elevate("agent reply for an automation");
  await sys.db.tx((sql) => sql`update one_crm.automation_agent_messages
    set reply_status = ${p.status}, reply_text = ${String(p.replyText ?? "").slice(0, 2000)}, reply_url = ${p.url ?? null}, replied_at = now()
    where correlation_id = ${p.correlationId} and agent_id = ${p.agentId}
      and (replied_at is null or reply_status <> 'done')`);
}

async function execute(ctx: ModuleContext, sql: Sql, act: Action, context: Record<string, any>, a: Automation, run: RunInfo): Promise<string> {
  const deal = context.deal as Row | undefined, contact = context.contact as Row | undefined;
  const who = (x: unknown): string | null => x === "deal_owner" ? deal?.owner_id ?? null : x === "contact_owner" ? contact?.owner_id ?? null : typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x) ? x : deal?.owner_id ?? contact?.owner_id ?? null;
  switch (act.type) {
    case "create_task": {
      const due = resolveDueAt(act, new Date());
      await logActivity(ctx, { type: "task", subject: String(act.subject), body: act.body ?? null, dealId: deal?.id ?? null, contactId: contact?.id ?? null, assigneeId: who(act.assignTo), dueAt: due?.toISOString() ?? null, idempotencyKey: `auto:${a.id}:${context.event?.dealId ?? contact?.id}:${act.subject}:${due?.toISOString().slice(0, 10)}` }, sql);
      return "create_task";
    }
    case "add_note":
      await logActivity(ctx, { type: "note", body: `${String(act.body)}\n\n(added by automation "${a.name}")`, dealId: deal?.id ?? null, contactId: contact?.id ?? null }, sql);
      return "add_note";
    case "enroll_sequence": {
      if (!contact) return "enroll_sequence: skipped (no contact)";
      const r = await enroll(ctx, { sequenceId: act.sequenceId, contactIds: [contact.id], dealId: deal?.id ?? null }, sql);
      return r.enrolled ? "enroll_sequence" : `enroll_sequence: skipped (${r.skipped[0]?.reason ?? "?"})`;
    }
    case "move_stage":
      if (!deal) return "move_stage: skipped (no deal)";
      if (deal.stage_id === act.stageId) return "move_stage: already there";
      await moveDealTo(ctx, deal.id, { stageId: act.stageId, lostReason: act.lostReason ?? `Set by automation "${a.name}"` }, sql);
      return "move_stage";
    case "assign_owner": {
      const owner = String(act.ownerId);
      if (deal) await sql`update one_crm.deals set owner_id = ${owner}, updated_at = now() where id = ${deal.id}`;
      else if (contact) await sql`update one_crm.contacts set owner_id = ${owner}, updated_at = now() where id = ${contact.id}`;
      await ctx.notify({ to: [owner], kind: "crm.deal_assigned", title: `Assigned to you: ${deal?.title ?? contact?.email ?? "a record"}`, link: deal ? ctx.href("deals", deal.id) : ctx.href("contacts", contact!.id) });
      return "assign_owner";
    }
    case "update_field": {
      const field = String(act.field);
      const [entity, key] = field.includes(".") ? (field.split(".", 2) as [string, string]) : [deal ? "deal" : "contact", field];
      if (entity === "contact" && contact && key === "lifecycle") {
        await sql`update one_crm.contacts set lifecycle = ${String(act.value)}, updated_at = now() where id = ${contact.id}`;
      } else if ((entity === "deal" && deal) || (entity === "contact" && contact)) {
        const custom = key.startsWith("custom_") ? key.slice(7) : key;
        if (!/^[a-z][a-z0-9_]{0,40}$/.test(custom)) throw new Error(`field "${field}" is not supported`);
        const table = entity === "deal" ? sql`one_crm.deals` : sql`one_crm.contacts`;
        await sql`update ${table} set custom = custom || ${sql.json({ [custom]: act.value ?? null }) as any}, updated_at = now() where id = ${(entity === "deal" ? deal : contact)!.id}`;
      } else return "update_field: skipped (no record)";
      return "update_field";
    }
    case "send_notification": {
      const to = who(act.to);
      if (to) await ctx.notify({ to: [to], kind: "crm.automation", title: String(act.message).slice(0, 200), link: deal ? ctx.href("deals", deal.id) : contact ? ctx.href("contacts", contact.id) : ctx.href() });
      return "send_notification";
    }
    case "ask_assistant":
      // AI calls can't run inside a transaction: queue as a note request for the assistant (W1: dedicated job).
      await logActivity(ctx, { type: "task", subject: `Assistant: ${String(act.instruction).slice(0, 200)}`, dealId: deal?.id ?? null, contactId: contact?.id ?? null, assigneeId: a.runAs ?? null, dueAt: new Date().toISOString() }, sql);
      return "ask_assistant";
    case "message_agent": {
      const pre = run.pre;
      const agentId = String(act.agentId);
      const agent = pre?.members.find((m) => m.principal.id === agentId && m.principal.kind === "agent" && !m.principal.system)?.principal;
      if (!pre || !agent) return "message_agent: skipped (agent no longer on the AI team)";
      // The message lands where the answerable person reads it: don't put records in it that they can't open.
      const req = run.requestedBy ? pre.requesterCtx.get(run.requestedBy) : null;
      if (req && ((deal && !canSee(req, deal.owner_id)) || (contact && !canSee(req, contact.owner_id))))
        return "message_agent: skipped (the person who last edited this automation can't see this record)";
      const text = finalAgentText(renderTemplate(String(act.message), agentMergeData(context, pre)).text);
      if (!text) return "message_agent: skipped (message was empty after filling fields)";
      const correlationId = agentCorrelationId(run.id, run.sent++);
      const card: EntityRef | undefined = deal ? { module: "crm", entity: "deal", id: deal.id } : contact ? { module: "crm", entity: "contact", id: contact.id } : undefined;
      const [row] = await sql<Row>`insert into one_crm.automation_agent_messages (workspace_id, run_id, automation_id, correlation_id, agent_id, agent_name, text, requested_by, card)
        values (one.current_workspace_id(), ${run.id}, ${a.id}, ${correlationId}, ${agentId}, ${agent.name}, ${text}, ${run.requestedBy}, ${card ? sql.json(card as any) as any : null}) returning id`;
      run.outbox.push({ rowId: row!.id, agentId, agentName: agent.name, text, correlationId, requestedBy: run.requestedBy, automationId: a.id, automationName: a.name, card });
      return "message_agent";
    }
    default:
      throw new Error(`unknown action ${String(act.type)}`);
  }
}
