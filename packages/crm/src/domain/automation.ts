/**
 * Automation rule engine: When [trigger] if [conditions…] then [actions…].
 * Pure evaluation. The engine decides; an executor (outside the domain core) performs the planned actions.
 * Guarantees: idempotent per (automation, event id); loop guard on event depth; every action permission-checked as
 * the automation's run_as principal before anything runs (all-or-nothing plan).
 */

export type ConditionOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "in" | "is_empty" | "is_not_empty";

export interface Condition {
  field: string; // dotted path into the evaluation context, e.g. "deal.amount_minor"
  op: ConditionOp;
  value?: unknown;
}

export interface Trigger {
  event?: string; // e.g. "crm.deal.stage_changed"
  schedule?: "daily";
  filter?: Record<string, unknown>; // payload key -> required value (scalar equality, or array = any of)
  /** W5 (N4): also run for changes an import or a sync made (OneEvent.source set). Off by default. */
  includeImported?: boolean;
}

export type ActionType =
  | "create_task"
  | "enroll_sequence"
  | "update_field"
  | "assign_owner"
  | "add_note"
  | "send_notification"
  | "move_stage"
  | "ask_assistant" // AI-gated
  | "message_agent"; // contract 1.2.1: hands the record to an agent; AI-off is a run result, not a gate

export interface Action {
  type: ActionType;
  [key: string]: unknown;
}

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  conditions: Condition[];
  actions: Action[];
  runAs: string | null;
}

export interface TriggerEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  depth?: number; // 0 for user/system-originated events; +1 for each event caused by an automation action
  /** Contract 1.3.1 OneEvent.source: present when an import or a sync caused the event. */
  source?: { provider: string; kind: string } | null;
}

/** Triggers that an import or a sync can fire (record created / changed by ctx.records.upsert). */
export const IMPORTABLE_TRIGGERS = new Set(["crm.contact.created", "crm.deal.created", "crm.deal.stage_changed", "crm.deal.won", "crm.deal.lost"]);

export const MAX_DEPTH = 3;

/** Permission each action needs (keys from spec 05). */
export const ACTION_PERMISSION: Record<ActionType, string> = {
  create_task: "crm.records.edit",
  enroll_sequence: "crm.sequences.enroll",
  update_field: "crm.records.edit",
  assign_owner: "crm.records.edit_all",
  add_note: "crm.records.edit",
  send_notification: "crm.records.view",
  move_stage: "crm.records.edit",
  ask_assistant: "crm.records.edit",
  message_agent: "crm.records.view",
};

/** Longest message an automation may send to an agent (contract MessageAgentInput.text). */
export const AGENT_MESSAGE_MAX = 4000;

/**
 * Fields `update_field` may never touch: identity/tenant, and fields with their own action + permission
 * (owner → assign_owner/edit_all, stage/pipeline/status → move_stage so the state machine runs).
 */
export const PROTECTED_FIELDS = new Set([
  "id", "workspace_id", "owner_id", "stage_id", "pipeline_id", "status", "closed_at", "lost_reason", "stage_entered_at",
  "created_by", "created_at", "updated_at", "deleted_at", "email_opt_out_at", "sms_opt_out_at", "telegram_opt_out_at",
  "consent_basis", "consent_recorded_at",
]);
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function protectedFieldOf(act: Action): string | null {
  if (act.type !== "update_field" || typeof act.field !== "string") return null;
  const leaf = act.field.split(".").pop() as string;
  return PROTECTED_FIELDS.has(leaf) || leaf.startsWith("_") ? act.field : null;
}

/** Actions that require the AI gate open (feature key from spec 06). */
export const ACTION_AI_FEATURE: Partial<Record<ActionType, string>> = { ask_assistant: "crm.automation_ai_action" };

export interface EvaluateDeps {
  /** context the conditions read from (deal, contact, company, event payload…) */
  context: Record<string, unknown>;
  /** true if a run for (automationId, eventId) already exists */
  alreadyRan: (automationId: string, eventId: string) => boolean;
  /** permission check as run_as principal */
  can: (principalId: string, permission: string) => boolean;
  /** AI gate state for this workspace */
  aiOpen: (feature: string) => boolean;
  /** true when the gate is closed because today's allowance is used up (not the plan); recorded in the reason */
  aiLimit?: (feature: string) => boolean;
}

export type RunStatus = "skipped" | "succeeded" | "failed";

export interface Plan {
  automationId: string;
  eventId: string;
  /** null = do not record a run (duplicate delivery, or automation not triggered by this event at all) */
  record: { status: RunStatus; reason?: string; depth: number } | null;
  actions: Action[];
  /** depth to stamp on events emitted by these actions */
  childDepth: number;
}

// ── Path + condition evaluation ─────────────────────────────────────────────────────────────────

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
}

/** Numbers compare numerically; ISO dates compare as time; everything else not ordered (returns null). */
function compare(a: unknown, b: unknown): number | null {
  const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" && !Number.isNaN(Number(x)) ? Number(x) : null);
  const na = num(a), nb = num(b);
  if (na !== null && nb !== null) return na - nb;
  const date = (x: unknown) => (x instanceof Date ? x.getTime() : typeof x === "string" && /^\d{4}-\d{2}-\d{2}/.test(x) ? Date.parse(x) : NaN);
  const da = date(a), db = date(b);
  if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db;
  return null;
}

function looseEq(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  const c = compare(a, b);
  if (c !== null) return c === 0;
  return a === b;
}

export function evaluateCondition(c: Condition, ctx: Record<string, unknown>): boolean {
  const v = getPath(ctx, c.field);
  switch (c.op) {
    case "is_empty": return isEmpty(v);
    case "is_not_empty": return !isEmpty(v);
    case "eq": return looseEq(v, c.value);
    case "neq": return !looseEq(v, c.value);
    case "gt": case "gte": case "lt": case "lte": {
      if (isEmpty(v)) return false;
      const r = compare(v, c.value);
      if (r === null) return false;
      return c.op === "gt" ? r > 0 : c.op === "gte" ? r >= 0 : c.op === "lt" ? r < 0 : r <= 0;
    }
    case "contains":
      if (typeof v === "string") return typeof c.value === "string" && v.toLowerCase().includes(c.value.toLowerCase());
      if (Array.isArray(v)) return v.some((x) => looseEq(x, c.value));
      return false;
    case "in":
      return Array.isArray(c.value) && c.value.some((x) => looseEq(v, x));
    default:
      return false;
  }
}

export function evaluateConditions(conditions: Condition[], ctx: Record<string, unknown>): { pass: boolean; failedIndex: number | null } {
  for (let i = 0; i < conditions.length; i++) {
    if (!evaluateCondition(conditions[i] as Condition, ctx)) return { pass: false, failedIndex: i };
  }
  return { pass: true, failedIndex: null };
}

export function triggerMatches(t: Trigger, ev: TriggerEvent): boolean {
  if (t.schedule) return ev.type === `schedule.${t.schedule}`;
  if (!t.event || t.event !== ev.type) return false;
  // A backfill of 5,000 imported contacts must not send 5,000 welcome emails (N4): opt-in per rule.
  if (ev.source && !t.includeImported) return false;
  // Bringing back an archived import record is not a new contact: no welcome flows (owner ruling M3).
  if ((ev.payload as { restored?: unknown } | null | undefined)?.restored === true) return false;
  for (const [k, want] of Object.entries(t.filter ?? {})) {
    const got = getPath(ev.payload, k);
    if (Array.isArray(want) ? !want.some((w) => looseEq(got, w)) : !looseEq(got, want)) return false;
  }
  return true;
}

// ── Validation (builder save-time) ──────────────────────────────────────────────────────────────

const OPS = new Set<ConditionOp>(["eq", "neq", "gt", "gte", "lt", "lte", "contains", "in", "is_empty", "is_not_empty"]);
const REQUIRED_ACTION_FIELDS: Record<ActionType, string[]> = {
  create_task: ["subject"],
  enroll_sequence: ["sequenceId"],
  update_field: ["field"],
  assign_owner: ["ownerId"],
  add_note: ["body"],
  send_notification: ["to", "message"],
  move_stage: ["stageId"],
  ask_assistant: ["instruction"],
  message_agent: ["agentId", "message"],
};

export function validateAutomation(a: Pick<Automation, "trigger" | "conditions" | "actions">): string[] {
  const errors: string[] = [];
  if (!a.trigger.event && !a.trigger.schedule) errors.push("trigger: choose an event or a schedule");
  if (a.trigger.event && a.trigger.schedule) errors.push("trigger: event and schedule are exclusive");
  a.conditions.forEach((c, i) => {
    if (!c.field) errors.push(`condition ${i + 1}: field missing`);
    if (!OPS.has(c.op)) errors.push(`condition ${i + 1}: unknown operator`);
    if (c.op === "in" && !Array.isArray(c.value)) errors.push(`condition ${i + 1}: "in" needs a list`);
  });
  if (a.actions.length === 0) errors.push("actions: add at least one action");
  a.actions.forEach((act, i) => {
    if (typeof act.type !== "string" || !has(REQUIRED_ACTION_FIELDS, act.type)) { errors.push(`action ${i + 1}: unknown type`); return; }
    const req = REQUIRED_ACTION_FIELDS[act.type];
    const pf = protectedFieldOf(act);
    if (pf) errors.push(`action ${i + 1}: field "${pf}" cannot be set by update_field`);
    for (const f of req ?? []) if (isEmpty(act[f])) errors.push(`action ${i + 1}: ${f} missing`);
    if (act.type === "message_agent" && typeof act.message === "string" && act.message.length > AGENT_MESSAGE_MAX)
      errors.push(`action ${i + 1}: message is longer than ${AGENT_MESSAGE_MAX} characters`);
  });
  return errors;
}

// ── Evaluation ──────────────────────────────────────────────────────────────────────────────────

export function evaluate(a: Automation, ev: TriggerEvent, deps: EvaluateDeps): Plan {
  const depth = ev.depth ?? 0;
  const base = { automationId: a.id, eventId: ev.id, actions: [] as Action[], childDepth: depth + 1 };
  if (!a.enabled || !triggerMatches(a.trigger, ev)) return { ...base, record: null };
  if (deps.alreadyRan(a.id, ev.id)) return { ...base, record: null };
  if (depth >= MAX_DEPTH) return { ...base, record: { status: "skipped", reason: `loop_guard: event depth ${depth} >= ${MAX_DEPTH}`, depth } };

  const cond = evaluateConditions(a.conditions, deps.context);
  if (!cond.pass) return { ...base, record: { status: "skipped", reason: `condition ${(cond.failedIndex as number) + 1} not met`, depth } };

  if (!a.runAs) return { ...base, record: { status: "failed", reason: "no run_as principal", depth } };
  for (const act of a.actions) {
    const perm = typeof act.type === "string" && has(ACTION_PERMISSION, act.type) ? ACTION_PERMISSION[act.type] : undefined;
    if (!perm) return { ...base, record: { status: "failed", reason: `unknown action ${String(act.type)}`, depth } };
    const pf = protectedFieldOf(act);
    if (pf) return { ...base, record: { status: "failed", reason: `protected field: ${pf}`, depth } };
    if (!deps.can(a.runAs, perm)) return { ...base, record: { status: "failed", reason: `permission denied: ${perm}`, depth } };
    const ai = has(ACTION_AI_FEATURE, act.type) ? ACTION_AI_FEATURE[act.type] : undefined;
    if (ai && !deps.aiOpen(ai)) return { ...base, record: { status: "failed", reason: `ai_gate_closed: ${ai}${deps.aiLimit?.(ai) ? " (daily_limit)" : ""}`, depth } };
  }
  return { ...base, record: { status: "succeeded", depth }, actions: a.actions.map((x) => ({ ...x })) };
}

/** Evaluate every automation for one event. Order is stable (by id) so runs are reproducible. */
export function evaluateAll(automations: Automation[], ev: TriggerEvent, deps: EvaluateDeps): Plan[] {
  return [...automations].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).map((a) => evaluate(a, ev, deps)).filter((p) => p.record !== null);
}

/** Resolve relative values in an action, e.g. create_task { dueInDays: 2 } -> dueAt. */
export function resolveDueAt(action: Action, now: Date): Date | null {
  const days = typeof action.dueInDays === "number" ? action.dueInDays : null;
  const hours = typeof action.dueInHours === "number" ? action.dueInHours : null;
  if (days === null && hours === null) return null;
  return new Date(now.getTime() + ((days ?? 0) * 24 + (hours ?? 0)) * 3_600_000);
}

// ── Message an agent (contract 1.2.1) ───────────────────────────────────────────────────────────

/** correlationId sent to messaging: the run id for a run's first message, "<run id>:<n>" for later ones. */
export function agentCorrelationId(runId: string, n: number): string {
  return n === 0 ? runId : `${runId}:${n}`;
}

/** Run-log text for an AI-gate skip. A used-up daily allowance must never read "AI is off" (a paying workspace). */
export const AGENT_SKIP_LIMIT = "skipped: this workspace has used today's AI allowance (it turns back on at 00:00 UTC), so the agent wasn't messaged";
export const AGENT_SKIP_AI_OFF = "skipped: AI is off for this workspace, so the agent wasn't messaged";
/** messaging's ai_off message when present ("Skipped: ..." -> "skipped: ..."), else the plan text. */
function aiOffText(message: unknown): string {
  const m = typeof message === "string" ? message.trim().replace(/\.$/, "") : "";
  if (!m) return AGENT_SKIP_AI_OFF;
  return /^skipped: /i.test(m) ? "skipped: " + m.slice(9) : `skipped: ${m.charAt(0).toLowerCase()}${m.slice(1)}`;
}

export type AgentMessageStatus = "pending" | "sent" | "ai_off" | "paused" | "loop_refused" | "chat_off" | "failed";

/** Map messaging's result (or the error the call threw) to what the run log stores. Never throws. */
export function agentCallOutcome(result: { status: string; message?: string; url?: string } | null, err: unknown, agentName: string):
  { status: AgentMessageStatus; message: string; url: string | null } {
  if (err) {
    const code = (err as { code?: string })?.code;
    if (code === "MODULE_INACTIVE") return { status: "chat_off", message: "skipped: Chat is off", url: null };
    if (code === "AGENT_PAUSED") return { status: "paused", message: `skipped: ${agentName} is paused`, url: null };
    if (code === "AI_GATE_CLOSED") {
      const limit = (err as { reason?: string })?.reason === "daily_limit";
      return { status: "ai_off", message: limit ? AGENT_SKIP_LIMIT : AGENT_SKIP_AI_OFF, url: null };
    }
    return { status: "failed", message: `failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`, url: null };
  }
  switch (result?.status) {
    case "sent": return { status: "sent", message: "sent", url: result.url ?? null };
    case "ai_off": return { status: "ai_off", message: aiOffText(result.message), url: null };
    case "paused": return { status: "paused", message: `skipped: ${agentName} is paused`, url: null };
    case "loop_refused": return { status: "loop_refused", message: result.message?.trim() || "skipped: not sent, so agents don't set each other off in a loop", url: null };
    default: return { status: "failed", message: `failed: unexpected answer from Chat (${String(result?.status)})`, url: null };
  }
}

/** Message text after merge fields are filled: trimmed, cut to the contract limit; null when nothing is left. */
export function finalAgentText(rendered: string): string | null {
  const t = rendered.trim();
  if (!t) return null;
  return t.length > AGENT_MESSAGE_MAX ? t.slice(0, AGENT_MESSAGE_MAX - 1) + "…" : t;
}
