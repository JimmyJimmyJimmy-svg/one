/**
 * Nurture sequences: linear steps with delays, one trigger, a set of exit conditions.
 * The scheduler is a pure function `planTick(enrollments, now)` that returns the actions to take; the job
 * runner applies them. Re-running a tick with the same inputs yields the same actions (idempotent), and
 * each action carries an idempotency key so a retried job cannot send the same step twice.
 *
 * Enrollments record WHICH steps (by stable step id) were sent, not a position. Editing a live sequence
 * (insert, delete, reorder) therefore never re-sends a step a contact already got and never skips one:
 * the next step is always the first step, in current order, not yet sent. Known, accepted edge: if the
 * next step is deleted, its replacement goes out at the deleted step's due time; a step inserted before
 * already-sent ones is sent next. Storage: enrollments.sent_step_ids exists from the first migration.
 */

export type SequenceStatus = "draft" | "active" | "paused";
export type EnrollmentStatus = "active" | "completed" | "exited";
export type ExitReason = "unsubscribed" | "deal_won" | "replied" | "manual" | "sequence_deleted" | "contact_deleted" | "contact_archived";

export type Trigger =
  | { type: "form"; formId: string }
  | { type: "segment_join"; segmentId: string }
  | { type: "crm_stage"; stage: string }
  | { type: "manual" };

export interface Step {
  /** Stable id; survives reordering. */
  id: string;
  position: number;
  delayMinutes: number;
  templateId: string;
}

export interface Sequence {
  id: string;
  status: SequenceStatus;
  trigger: Trigger;
  exitOn: Array<"unsubscribed" | "deal_won" | "replied">;
  steps: Step[];
}

export interface Enrollment {
  id: string;
  sequenceId: string;
  contactId: string;
  /** Ids of steps already sent, in send order. */
  sentStepIds: string[];
  nextRunAt: string | null;
  status: EnrollmentStatus;
  exitReason?: ExitReason | null;
}

export const MAX_STEPS = 20;
export const MAX_DELAY_MINUTES = 60 * 24 * 365;

export function validateSequence(seq: Pick<Sequence, "trigger" | "steps">): string[] {
  const errors: string[] = [];
  if (seq.steps.length === 0) errors.push("Add at least one email.");
  if (seq.steps.length > MAX_STEPS) errors.push(`A sequence can have at most ${MAX_STEPS} emails.`);
  const positions = seq.steps.map((s) => s.position).sort((a, b) => a - b);
  positions.forEach((p, i) => {
    if (p !== i) errors.push("Step positions must run 0, 1, 2, ... without gaps.");
  });
  if (new Set(seq.steps.map((s) => s.id)).size !== seq.steps.length || seq.steps.some((s) => !s.id)) {
    errors.push("Each step needs its own id.");
  }
  for (const s of seq.steps) {
    if (!Number.isInteger(s.delayMinutes) || s.delayMinutes < 0 || s.delayMinutes > MAX_DELAY_MINUTES) {
      errors.push(`Step ${s.position + 1}: delay must be between 0 minutes and 1 year.`);
    }
    if (!s.templateId) errors.push(`Step ${s.position + 1}: choose an email.`);
  }
  const t = seq.trigger;
  if (t.type === "form" && !t.formId) errors.push("Choose the form that starts this sequence.");
  if (t.type === "segment_join" && !t.segmentId) errors.push("Choose the segment that starts this sequence.");
  if (t.type === "crm_stage" && !t.stage) errors.push("Choose the deal stage that starts this sequence.");
  return [...new Set(errors)];
}

/** Sequence lifecycle. Activation requires a valid sequence. */
export function transitionSequence(
  seq: Pick<Sequence, "status" | "trigger" | "steps">,
  to: SequenceStatus,
): { ok: true; status: SequenceStatus } | { ok: false; error: string } {
  const allowed: Record<SequenceStatus, SequenceStatus[]> = {
    draft: ["active"],
    active: ["paused"],
    paused: ["active", "draft"],
  };
  if (!allowed[seq.status].includes(to)) return { ok: false, error: `Cannot go from ${seq.status} to ${to}.` };
  if (to === "active") {
    const errors = validateSequence(seq);
    if (errors.length) return { ok: false, error: errors[0]! };
  }
  return { ok: true, status: to };
}

const sorted = (steps: Step[]) => [...steps].sort((a, b) => a.position - b.position);
const addMinutes = (iso: string | Date, m: number) => new Date(new Date(iso).getTime() + m * 60_000).toISOString();

/** Does this event start the sequence for a contact? */
export function triggerMatches(
  trigger: Trigger,
  event:
    | { type: "form_submitted"; formId: string }
    | { type: "segment_joined"; segmentId: string }
    | { type: "crm_stage_changed"; stage: string }
    | { type: "manual" },
): boolean {
  switch (trigger.type) {
    case "form": return event.type === "form_submitted" && event.formId === trigger.formId;
    case "segment_join": return event.type === "segment_joined" && event.segmentId === trigger.segmentId;
    case "crm_stage": return event.type === "crm_stage_changed" && event.stage.toLowerCase() === trigger.stage.toLowerCase();
    case "manual": return event.type === "manual";
  }
}

/**
 * Enroll a contact. Returns null if the sequence isn't active or the contact is already (or was) enrolled:
 * one enrollment per (sequence, contact), so a second form submission does not restart the drip.
 */
export function enroll(
  seq: Sequence,
  contactId: string,
  existing: Enrollment | null | undefined,
  now: Date,
  id: string,
): Enrollment | null {
  if (seq.status !== "active" || existing) return null;
  const first = sorted(seq.steps)[0];
  if (!first) return null;
  return {
    id,
    sequenceId: seq.id,
    contactId,
    sentStepIds: [],
    nextRunAt: addMinutes(now, first.delayMinutes),
    status: "active",
    exitReason: null,
  };
}

export type TickAction =
  | { kind: "send"; enrollmentId: string; contactId: string; templateId: string; stepId: string; idempotencyKey: string }
  | { kind: "advance"; enrollmentId: string; sentStepId: string; nextRunAt: string }
  | { kind: "complete"; enrollmentId: string; sentStepId?: string };

/**
 * For every active enrollment whose next unsent step is due, emit a send plus either an advance (with the next
 * step's due time, measured from the moment this step was due, so delays don't drift with job lateness
 * unless the job is very late) or a completion. Paused sequences produce nothing; their enrollments wait.
 */
export function planTick(sequences: Sequence[], enrollments: Enrollment[], now: Date): TickAction[] {
  const byId = new Map(sequences.map((s) => [s.id, s]));
  const actions: TickAction[] = [];
  for (const e of enrollments) {
    if (e.status !== "active" || !e.nextRunAt) continue;
    if (Date.parse(e.nextRunAt) > now.getTime()) continue;
    const seq = byId.get(e.sequenceId);
    if (!seq || seq.status !== "active") continue;
    const sent = new Set(e.sentStepIds);
    const remaining = sorted(seq.steps).filter((s) => !sent.has(s.id));
    const step = remaining[0];
    if (!step) {
      actions.push({ kind: "complete", enrollmentId: e.id });
      continue;
    }
    actions.push({
      kind: "send",
      enrollmentId: e.id,
      contactId: e.contactId,
      templateId: step.templateId,
      stepId: step.id,
      idempotencyKey: `seq:${e.id}:${step.id}`,
    });
    const next = remaining[1];
    if (next) {
      // Anchor on the scheduled time; if we are more than one full delay late, anchor on now instead.
      const anchored = addMinutes(e.nextRunAt, next.delayMinutes);
      const nextRunAt = Date.parse(anchored) <= now.getTime() ? addMinutes(now, next.delayMinutes) : anchored;
      actions.push({ kind: "advance", enrollmentId: e.id, sentStepId: step.id, nextRunAt });
    } else {
      actions.push({ kind: "complete", enrollmentId: e.id, sentStepId: step.id });
    }
  }
  return actions;
}

/** Apply a tick's non-send actions to an enrollment (the job runner does this after a successful send). */
export function applyAction(e: Enrollment, a: TickAction): Enrollment {
  if (a.enrollmentId !== e.id || e.status !== "active") return e;
  const sentStepIds = "sentStepId" in a && a.sentStepId && !e.sentStepIds.includes(a.sentStepId) ? [...e.sentStepIds, a.sentStepId] : e.sentStepIds;
  if (a.kind === "advance") return { ...e, sentStepIds, nextRunAt: a.nextRunAt };
  if (a.kind === "complete") return { ...e, sentStepIds, status: "completed", nextRunAt: null };
  return e;
}

/** Exit an enrollment when one of the sequence's exit conditions occurs. Manual/deletion exits always apply. */
export function exitIfMatched(seq: Pick<Sequence, "exitOn">, e: Enrollment, reason: ExitReason): Enrollment {
  if (e.status !== "active") return e;
  const always: ExitReason[] = ["manual", "sequence_deleted", "contact_deleted", "contact_archived", "unsubscribed"];
  const applies = always.includes(reason) || (seq.exitOn as string[]).includes(reason);
  return applies ? { ...e, status: "exited", exitReason: reason, nextRunAt: null } : e;
}
