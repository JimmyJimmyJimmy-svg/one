/**
 * Input validation for the plan area (goals, tests, campaigns, creative, calendar). Pure: no database, no core.
 * Every API handler and agent tool runs its input through these before touching the database.
 */
import type { MetricKey, ScopeType } from "../domain/analytics.ts";
import type { CampaignStatus } from "../domain/plan.ts";
import type { CalendarStatus, Channel } from "../domain/calendar.ts";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string; field?: string };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (field: string, error: string): { ok: false; error: string; field: string } => ({ ok: false, error, field });

export const METRICS: { key: MetricKey; label: string; rate: boolean }[] = [
  { key: "form_conversion_rate", label: "Form conversion rate (%)", rate: true },
  { key: "visits", label: "Visits", rate: false },
  { key: "unique_visitors", label: "Daily unique visitors", rate: false },
  { key: "submissions", label: "Form submissions", rate: false },
  { key: "leads", label: "Leads", rate: false },
  { key: "email_open_rate", label: "Email open rate (%)", rate: true },
  { key: "email_click_rate", label: "Email click rate (%)", rate: true },
  { key: "unsubscribe_rate", label: "Unsubscribe rate (%)", rate: true },
  { key: "deals_won", label: "Deals won", rate: false },
  { key: "custom", label: "Something else (enter it yourself)", rate: false },
];
export const SCOPES: { key: ScopeType; label: string }[] = [
  { key: "campaign", label: "Campaigns" },
  { key: "page", label: "Website pages" },
  { key: "site", label: "Websites" },
  { key: "send", label: "Email broadcasts" },
];
export const CHANNELS: { key: Channel; label: string }[] = [
  { key: "email", label: "Email" },
  { key: "web", label: "Website" },
  { key: "social", label: "Social" },
  { key: "ads", label: "Ads" },
  { key: "other", label: "Other" },
];
export const CAMPAIGN_STATUSES: CampaignStatus[] = ["draft", "active", "completed", "archived"];
export const CALENDAR_STATUSES: CalendarStatus[] = ["planned", "ready", "done", "skipped"];
export const ASSET_KINDS = ["copy", "ad", "image", "email_snippet"] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;

function text(v: unknown, field: string, label: string, opts: { min?: number; max: number }): Result<string> {
  if (v === null || v === undefined) v = "";
  if (typeof v !== "string") return fail(field, `${label} must be text.`);
  const s = v.trim();
  if ((opts.min ?? 0) > 0 && s.length < (opts.min ?? 0)) return fail(field, opts.min === 1 ? `Add a ${label.toLowerCase()}.` : `${label} is too short.`);
  if (s.length > opts.max) return fail(field, `${label} can be at most ${opts.max} characters.`);
  return ok(s);
}

function uuidOrNull(v: unknown, field: string): Result<string | null> {
  if (v === null || v === undefined || v === "") return ok(null);
  return typeof v === "string" && UUID.test(v) ? ok(v.toLowerCase()) : fail(field, "Pick an item from the list.");
}

export function isYmd(v: unknown): v is string {
  return typeof v === "string" && YMD.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
}

function dateOrNull(v: unknown, field: string, label: string): Result<string | null> {
  if (v === null || v === undefined || v === "") return ok(null);
  return isYmd(v) ? ok(v) : fail(field, `${label} must be a date (YYYY-MM-DD).`);
}

/** ISO instant or YYYY-MM-DD (start of that UTC day). */
function instantOrNull(v: unknown, field: string, label: string): Result<string | null> {
  if (v === null || v === undefined || v === "") return ok(null);
  if (isYmd(v)) return ok(`${v}T00:00:00.000Z`);
  if (typeof v === "string" && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return ok(new Date(t).toISOString());
  }
  return fail(field, `${label} must be a date.`);
}

function numOrNull(v: unknown, field: string, label: string): Result<number | null> {
  if (v === null || v === undefined || v === "") return ok(null);
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim().replace(/%$/, "")) : NaN;
  if (!Number.isFinite(n)) return fail(field, `${label} must be a number.`);
  if (Math.abs(n) > 1e12) return fail(field, `${label} is too large.`);
  return ok(n);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string, label: string): Result<T> {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? ok(v as T) : fail(field, `Choose a ${label.toLowerCase()}.`);
}

/** Run validators over the keys present in `input`; collects the first error. */
function build<T extends Record<string, unknown>>(steps: Array<[keyof T & string, () => Result<unknown>]>, input: Record<string, unknown>, partial: boolean): Result<Partial<T>> {
  const out: Record<string, unknown> = {};
  for (const [key, run] of steps) {
    if (partial && !has(input, key)) continue;
    const r = run();
    if (!r.ok) return r;
    out[key] = r.value;
  }
  return ok(out as Partial<T>);
}

/* ───────────── goals ───────────── */

export interface GoalInput { title: string; goal: string; periodStart: string | null; periodEnd: string | null; status: "active" | "archived" }

export function parseGoal(input: Record<string, unknown>, partial = false): Result<Partial<GoalInput>> {
  const r = build<GoalInput & Record<string, unknown>>([
    ["title", () => text(input.title, "title", "Name", { min: 1, max: 120 })],
    ["goal", () => text(input.goal, "goal", "Goal", { max: 1000 })],
    ["periodStart", () => dateOrNull(input.periodStart, "periodStart", "Start date")],
    ["periodEnd", () => dateOrNull(input.periodEnd, "periodEnd", "End date")],
    ["status", () => (input.status === undefined ? ok("active") : oneOf(input.status, ["active", "archived"] as const, "status", "status"))],
  ], input, partial);
  if (!r.ok) return r;
  const v = r.value;
  if (v.periodStart && v.periodEnd && v.periodEnd < v.periodStart) return fail("periodEnd", "The end date is before the start date.");
  return r;
}

/* ───────────── hypotheses (shown as "tests") ───────────── */

export interface HypothesisInput {
  strategyId: string;
  statement: string;
  metricKey: MetricKey;
  scopeType: ScopeType;
  scopeIds: string[];
  baseline: number | null;
  target: number;
}

export function parseHypothesis(input: Record<string, unknown>, partial = false): Result<Partial<HypothesisInput>> {
  const r = build<HypothesisInput & Record<string, unknown>>([
    ["strategyId", () => {
      const u = uuidOrNull(input.strategyId, "strategyId");
      return u.ok && !u.value ? fail("strategyId", "Pick the goal this test belongs to.") : u;
    }],
    ["statement", () => text(input.statement, "statement", "What you expect", { min: 3, max: 300 })],
    ["metricKey", () => oneOf(input.metricKey, METRICS.map((m) => m.key), "metricKey", "number to watch")],
    ["scopeType", () => (input.scopeType === undefined ? ok("campaign") : oneOf(input.scopeType, SCOPES.map((s) => s.key), "scopeType", "what to measure"))],
    ["scopeIds", () => {
      const v = input.scopeIds ?? [];
      if (!Array.isArray(v) || v.length > 50) return fail("scopeIds", "Pick up to 50 items to measure.");
      const ids: string[] = [];
      for (const x of v) {
        if (typeof x !== "string" || !UUID.test(x)) return fail("scopeIds", "Pick items from the list.");
        if (!ids.includes(x.toLowerCase())) ids.push(x.toLowerCase());
      }
      return ok(ids);
    }],
    ["baseline", () => numOrNull(input.baseline, "baseline", "Starting value")],
    ["target", () => {
      const n = numOrNull(input.target, "target", "Target");
      return n.ok && n.value === null ? fail("target", "Add a target.") : n;
    }],
  ], input, partial);
  if (!r.ok) return r;
  const v = r.value;
  const metric = METRICS.find((m) => m.key === v.metricKey);
  if (metric?.rate) {
    for (const k of ["baseline", "target"] as const) {
      const n = v[k];
      if (n !== undefined && n !== null && (n < 0 || n > 100)) return fail(k, "Percentages go from 0 to 100.");
    }
  }
  return r;
}

/* ───────────── campaigns ───────────── */

export interface CampaignInput {
  name: string;
  strategyId: string | null;
  hypothesisId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  channels: Channel[];
  status: CampaignStatus;
}

export function parseCampaign(input: Record<string, unknown>, partial = false): Result<Partial<CampaignInput>> {
  const r = build<CampaignInput & Record<string, unknown>>([
    ["name", () => text(input.name, "name", "Name", { min: 1, max: 120 })],
    ["strategyId", () => uuidOrNull(input.strategyId, "strategyId")],
    ["hypothesisId", () => uuidOrNull(input.hypothesisId, "hypothesisId")],
    ["startsAt", () => instantOrNull(input.startsAt, "startsAt", "Start date")],
    ["endsAt", () => instantOrNull(input.endsAt, "endsAt", "End date")],
    ["channels", () => {
      const v = input.channels ?? [];
      if (!Array.isArray(v)) return fail("channels", "Pick channels from the list.");
      const out: Channel[] = [];
      for (const c of v) {
        const one = oneOf(c, CHANNELS.map((x) => x.key), "channels", "channel");
        if (!one.ok) return one;
        if (!out.includes(one.value)) out.push(one.value);
      }
      return ok(out);
    }],
    ["status", () => (input.status === undefined ? ok("draft") : oneOf(input.status, CAMPAIGN_STATUSES, "status", "status"))],
  ], input, partial);
  if (!r.ok) return r;
  const v = r.value;
  if (v.startsAt && v.endsAt && v.endsAt < v.startsAt) return fail("endsAt", "The end date is before the start date.");
  return r;
}

/* ───────────── creative ───────────── */

export interface AssetBody { headline: string; primary: string; cta: string; notes: string; imageUrl?: string; alt?: string }
export interface AssetInput { kind: AssetKind; title: string; body: AssetBody; status: "draft" | "approved" }

export function parseAsset(input: Record<string, unknown>, partial = false): Result<Partial<AssetInput>> {
  return build<AssetInput & Record<string, unknown>>([
    ["kind", () => oneOf(input.kind, ASSET_KINDS, "kind", "type")],
    ["title", () => text(input.title, "title", "Name", { min: 1, max: 120 })],
    ["body", () => {
      const b = (input.body && typeof input.body === "object" && !Array.isArray(input.body) ? input.body : {}) as Record<string, unknown>;
      const parts: Array<[keyof AssetBody, string, number]> = [["headline", "Headline", 200], ["primary", "Main text", 3000], ["cta", "Button text", 80], ["notes", "Notes", 2000], ["alt", "Image description", 300]];
      const out: Partial<AssetBody> = {};
      for (const [k, label, max] of parts) {
        const t = text(b[k], `body.${k}`, label, { max });
        if (!t.ok) return t;
        out[k] = t.value;
      }
      return ok(out as AssetBody);
    }],
    ["status", () => (input.status === undefined ? ok("draft") : oneOf(input.status, ["draft", "approved"] as const, "status", "status"))],
  ], input, partial);
}

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/* ───────────── calendar ───────────── */

/** Offset (ms) of a time zone at an instant: local wall time minus UTC. */
function zoneOffset(at: number, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at));
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second"));
    return local - Math.floor(at / 1000) * 1000;
  } catch {
    return null;
  }
}

/** A wall-clock date + time in a time zone, as a UTC ISO instant. null for bad input. */
export function zonedToUtc(ymd: string, hm: string, timeZone: string): string | null {
  if (!isYmd(ymd) || !HM.test(hm)) return null;
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const [h, mi] = hm.split(":").map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const o1 = zoneOffset(guess, timeZone);
  if (o1 === null) return null;
  let t = guess - o1;
  const o2 = zoneOffset(t, timeZone);
  if (o2 !== null && o2 !== o1) t = guess - o2;
  return new Date(t).toISOString();
}

/** Local "HH:MM" of an instant in a time zone. */
export function localTime(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  } catch {
    return "09:00";
  }
}

export interface CalendarInput {
  title: string;
  channel: Channel;
  scheduledAt: string;
  campaignId: string | null;
  assetId: string | null;
  notes: string;
  status: CalendarStatus;
}

/** Accepts scheduledAt (ISO instant) or date + time (wall clock in the business time zone). */
export function parseCalendarItem(input: Record<string, unknown>, timeZone: string, partial = false): Result<Partial<CalendarInput>> {
  const wantsTime = has(input, "scheduledAt") || has(input, "date") || has(input, "time");
  const r = build<CalendarInput & Record<string, unknown>>([
    ["title", () => text(input.title, "title", "Title", { min: 1, max: 160 })],
    ["channel", () => (input.channel === undefined ? ok("other") : oneOf(input.channel, CHANNELS.map((c) => c.key), "channel", "channel"))],
    ["campaignId", () => uuidOrNull(input.campaignId, "campaignId")],
    ["assetId", () => uuidOrNull(input.assetId, "assetId")],
    ["notes", () => text(input.notes, "notes", "Notes", { max: 2000 })],
    ["status", () => (input.status === undefined ? ok("planned") : oneOf(input.status, CALENDAR_STATUSES, "status", "status"))],
  ], input, partial);
  if (!r.ok) return r;
  if (!partial || wantsTime) {
    if (has(input, "scheduledAt")) {
      const t = instantOrNull(input.scheduledAt, "scheduledAt", "Date");
      if (!t.ok) return t;
      if (!t.value) return fail("scheduledAt", "Pick a date.");
      r.value.scheduledAt = t.value;
    } else {
      const date = typeof input.date === "string" ? input.date : "";
      const time = typeof input.time === "string" && input.time ? input.time : "09:00";
      if (!isYmd(date)) return fail("date", "Pick a date.");
      if (!HM.test(time)) return fail("time", "Pick a time.");
      const at = zonedToUtc(date, time, timeZone);
      if (!at) return fail("date", "Pick a date.");
      r.value.scheduledAt = at;
    }
  }
  return r;
}

/* ───────────── misc ───────────── */

export function parseDays(v: unknown, def: number, max: number): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n >= 1 && n <= max ? n : def;
}

export function addDaysYmd(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** How a metric value reads to a person. null -> "Not enough data". */
export function formatMetric(key: MetricKey, v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "Not enough data";
  if (METRICS.find((m) => m.key === key)?.rate) return `${Math.round(v * 100) / 100}%`;
  return Math.round(v * 100) / 100 === Math.round(v) ? Math.round(v).toLocaleString("en-US") : String(Math.round(v * 100) / 100);
}

/** Sample size used for the decide suggestion: the denominator a rate is computed over, or the count itself. */
export function sampleSizeFor(key: MetricKey, t: { visits: number; uniqueVisitors: number; submissions: number; delivered: number }): number {
  switch (key) {
    case "email_open_rate":
    case "email_click_rate":
    case "unsubscribe_rate":
      return t.delivered;
    case "form_conversion_rate":
      return t.uniqueVisitors || t.visits;
    case "submissions":
    case "leads":
      return Math.max(t.submissions, t.uniqueVisitors || t.visits);
    default:
      return t.uniqueVisitors || t.visits;
  }
}

/** Parse a model reply into copy variants: a JSON array of {headline, primary, cta}, or blank-line separated blocks. */
export function parseVariants(reply: string, max: number): Array<{ headline: string; primary: string; cta: string }> {
  const clip = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : "");
  const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(reply.slice(start, end + 1)) as unknown;
      if (Array.isArray(arr)) {
        const out = arr
          .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
          .map((x) => ({ headline: clip(x.headline, 200), primary: clip(x.primary ?? x.body ?? x.text, 3000), cta: clip(x.cta, 80) }))
          .filter((x) => x.headline || x.primary);
        if (out.length) return out.slice(0, max);
      }
    } catch {
      /* fall through */
    }
  }
  return reply
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((b) => {
      const [first, ...rest] = b.split("\n");
      return { headline: clip(first?.replace(/^\s*(\d+[.)]|[-*])\s*/, ""), 200), primary: clip(rest.join("\n"), 3000), cta: "" };
    });
}
