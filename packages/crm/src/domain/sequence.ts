/**
 * Sequence scheduler: send windows, daily caps, opt-out / allow-list gating, enrollment advancement.
 * Pure: the tick job loads due enrollments, asks `decideStep`, performs the send, then calls `advance`.
 */
import { addDays, isValidTimeZone, parseHHMM, zonedParts, zonedToInstant } from "./time.ts";

export type Channel = "email" | "sms" | "telegram";
export type StepChannel = Channel | "task";

export interface SendWindow {
  days: number[]; // ISO weekdays allowed, 1 = Mon … 7 = Sun
  start: string; // "HH:MM" local
  end: string; // "HH:MM" local, exclusive; end <= start is invalid (no overnight windows in v1)
  tz: "contact" | string; // "contact" = contact's timezone, else IANA zone
}

export interface SequenceStep {
  position: number; // 0-based, contiguous
  channel: StepChannel;
  delayMinutes: number; // after previous step (or after enrollment for step 0)
}

export interface SequenceConfig {
  id: string;
  status: "draft" | "active" | "paused" | "archived";
  sendWindow: SendWindow;
  dailyCap: number; // max sends per sequence per local day; 0 = no cap
  stopOnReply: boolean;
  steps: SequenceStep[];
  /** zone used when window.tz = "contact" and the contact has none (workspace default) */
  fallbackTz: string;
}

export type EnrollmentStatus = "active" | "paused" | "completed" | "replied" | "bounced" | "unsubscribed" | "stopped" | "failed";

export interface Enrollment {
  id: string;
  status: EnrollmentStatus;
  currentPosition: number; // next step to run
  nextRunAt: Date | null;
}

export interface ContactReach {
  timezone?: string | null;
  email?: string | null;
  phone?: string | null;
  telegramChatId?: string | number | null;
  emailOptOutAt?: Date | null;
  smsOptOutAt?: Date | null;
  telegramOptOutAt?: Date | null;
  deletedAt?: Date | null;
}

export function validateWindow(w: SendWindow): string[] {
  const errs: string[] = [];
  const s = parseHHMM(w.start), e = parseHHMM(w.end);
  if (!s) errs.push("start must be HH:MM");
  if (!e) errs.push("end must be HH:MM");
  if (s && e && e.hour * 60 + e.minute <= s.hour * 60 + s.minute) errs.push("end must be after start");
  if (w.days.length === 0) errs.push("choose at least one day");
  if (w.days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) errs.push("days must be 1..7");
  if (w.tz !== "contact" && !isValidTimeZone(w.tz)) errs.push("unknown time zone");
  return errs;
}

export function windowTz(w: SendWindow, contactTz: string | null | undefined, fallbackTz: string): string {
  if (w.tz !== "contact") return w.tz;
  return isValidTimeZone(contactTz) ? contactTz : fallbackTz;
}

/**
 * Earliest instant ≥ `earliest` that falls inside the send window in zone `tz`.
 * Inside window → `earliest` itself; otherwise the start of the next allowed window.
 */
export function nextSendTime(earliest: Date, w: SendWindow, tz: string): Date {
  const s = parseHHMM(w.start), e = parseHHMM(w.end);
  if (!s || !e) throw new RangeError("invalid send window");
  const allowed = new Set(w.days);
  const z = zonedParts(earliest, tz);
  // 0..8: one extra day covers zones that skipped a calendar day (e.g. Pacific/Apia 2011-12-30).
  // DST gaps shift a window start forward by the gap (02:30 → 03:30); this never loops or double-sends.
  for (let i = 0; i <= 8; i++) {
    const d = addDays(z.year, z.month, z.day, i);
    const wd = zonedParts(zonedToInstant(d.year, d.month, d.day, 12, 0, tz), tz).isoWeekday;
    if (!allowed.has(wd)) continue;
    const startAt = zonedToInstant(d.year, d.month, d.day, s.hour, s.minute, tz);
    const endAt = zonedToInstant(d.year, d.month, d.day, e.hour, e.minute, tz);
    if (earliest >= endAt) continue;
    return earliest >= startAt ? earliest : startAt;
  }
  throw new RangeError("no send window found within 9 days"); // unreachable for a valid window
}

/** Start of the next allowed window on a later local day than `instant` (used when today's cap is used up). */
export function nextDayWindowStart(instant: Date, w: SendWindow, tz: string): Date {
  const z = zonedParts(instant, tz);
  const d = addDays(z.year, z.month, z.day, 1);
  return nextSendTime(zonedToInstant(d.year, d.month, d.day, 0, 0, tz), w, tz);
}

function reachable(ch: Channel, c: ContactReach): boolean {
  if (ch === "email") return !!c.email;
  if (ch === "sms") return !!c.phone;
  return c.telegramChatId !== null && c.telegramChatId !== undefined && c.telegramChatId !== "";
}

function optedOut(ch: Channel, c: ContactReach): boolean {
  return !!(ch === "email" ? c.emailOptOutAt : ch === "sms" ? c.smsOptOutAt : c.telegramOptOutAt);
}

export interface DecideInput {
  sequence: SequenceConfig;
  enrollment: Enrollment;
  contact: ContactReach;
  now: Date;
  sentTodayForSequence: number; // messages already sent today (sequence-local day) by this sequence
  /** staging guard: when set, only these recipient addresses/numbers may receive; others → blocked_allowlist */
  allowList?: Set<string> | null;
}

export type Decision =
  | { kind: "wait"; until: Date; reason: "not_due" | "outside_window" | "daily_cap" }
  | { kind: "send"; channel: Channel; step: SequenceStep; idempotencyKey: string; to: string }
  | { kind: "create_task"; step: SequenceStep; idempotencyKey: string }
  | { kind: "skip_step"; step: SequenceStep; reason: "blocked_allowlist" | "unreachable" }
  | { kind: "end"; status: EnrollmentStatus; reason: string }
  | { kind: "noop"; reason: string };

export function idempotencyKey(enrollmentId: string, position: number): string {
  return `enrollment:${enrollmentId}:step:${position}`;
}

export function normalizeRecipient(ch: Channel, c: ContactReach): string {
  if (ch === "email") return (c.email ?? "").trim().toLowerCase();
  if (ch === "sms") return (c.phone ?? "").replace(/[^\d+]/g, "");
  return String(c.telegramChatId ?? "");
}

/** What the tick should do with one enrollment right now. */
export function decideStep(input: DecideInput): Decision {
  const { sequence: seq, enrollment: en, contact, now } = input;
  if (en.status !== "active") return { kind: "noop", reason: `enrollment ${en.status}` };
  if (seq.status !== "active") return { kind: "noop", reason: `sequence ${seq.status}` };
  if (contact.deletedAt) return { kind: "end", status: "stopped", reason: "contact deleted" };
  const step = seq.steps.find((s) => s.position === en.currentPosition);
  if (!step) return { kind: "end", status: "completed", reason: "no more steps" };
  if (en.nextRunAt && now < en.nextRunAt) return { kind: "wait", until: en.nextRunAt, reason: "not_due" };

  const key = idempotencyKey(en.id, step.position);
  if (step.channel === "task") return { kind: "create_task", step, idempotencyKey: key };

  if (optedOut(step.channel, contact)) return { kind: "end", status: "unsubscribed", reason: `opted out of ${step.channel}` };
  if (!reachable(step.channel, contact)) return { kind: "skip_step", step, reason: "unreachable" };

  const tz = windowTz(seq.sendWindow, contact.timezone, seq.fallbackTz);
  const at = nextSendTime(now, seq.sendWindow, tz);
  if (at > now) return { kind: "wait", until: at, reason: "outside_window" };
  if (seq.dailyCap > 0 && input.sentTodayForSequence >= seq.dailyCap) {
    return { kind: "wait", until: nextDayWindowStart(now, seq.sendWindow, tz), reason: "daily_cap" };
  }
  const to = normalizeRecipient(step.channel, contact);
  if (input.allowList && !input.allowList.has(to)) return { kind: "skip_step", step, reason: "blocked_allowlist" };
  return { kind: "send", channel: step.channel, step, idempotencyKey: key, to };
}

/** First run time on enrollment: delay of step 0 after `now`. Window is applied at tick time. */
export function startEnrollment(seq: Pick<SequenceConfig, "steps">, now: Date): Pick<Enrollment, "status" | "currentPosition" | "nextRunAt"> {
  const first = [...seq.steps].sort((a, b) => a.position - b.position)[0];
  if (!first) return { status: "completed", currentPosition: 0, nextRunAt: null };
  return { status: "active", currentPosition: first.position, nextRunAt: new Date(now.getTime() + first.delayMinutes * 60_000) };
}

/** After a step was handled (sent / task created / skipped) at `doneAt`: move to the next step or complete. */
export function advance(seq: Pick<SequenceConfig, "steps">, en: Enrollment, doneAt: Date): Enrollment {
  const next = seq.steps.find((s) => s.position === en.currentPosition + 1);
  if (!next) return { ...en, status: "completed", currentPosition: en.currentPosition + 1, nextRunAt: null };
  return { ...en, currentPosition: next.position, nextRunAt: new Date(doneAt.getTime() + next.delayMinutes * 60_000) };
}

/** Apply a wait decision. */
export function defer(en: Enrollment, until: Date): Enrollment {
  return { ...en, nextRunAt: until };
}

/** Terminal transitions from outside events (reply, bounce, unsubscribe, manual stop). */
export function endOnEvent(
  seq: Pick<SequenceConfig, "stopOnReply">, en: Enrollment, event: "replied" | "bounced" | "unsubscribed" | "stopped",
): Enrollment {
  if (en.status !== "active" && en.status !== "paused") return en;
  if (event === "replied" && !seq.stopOnReply) return en;
  return { ...en, status: event, nextRunAt: null };
}

export function pause(en: Enrollment): Enrollment {
  return en.status === "active" ? { ...en, status: "paused" } : en;
}
/** Resume: a step overdue during the pause runs at the next tick (window still applies). */
export function resume(en: Enrollment, now: Date): Enrollment {
  if (en.status !== "paused") return en;
  return { ...en, status: "active", nextRunAt: en.nextRunAt && en.nextRunAt < now ? now : en.nextRunAt };
}

/** Steps must be contiguous 0..n-1 with non-negative integer delays. */
export function validateSteps(steps: SequenceStep[]): string[] {
  const errs: string[] = [];
  const pos = [...steps].map((s) => s.position).sort((a, b) => a - b);
  pos.forEach((p, i) => { if (p !== i) errs.push("step positions must be 0..n-1 without gaps"); });
  if (steps.some((s) => !Number.isInteger(s.delayMinutes) || s.delayMinutes < 0)) errs.push("delays must be whole minutes ≥ 0");
  return [...new Set(errs)];
}
