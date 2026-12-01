/**
 * Strategy → hypotheses → campaigns. A hypothesis states a metric, a baseline and a target; its progress is
 * computed from live stats, and a person decides when it is validated or invalidated (the system suggests).
 */
import { LOWER_IS_BETTER, type MetricKey } from "./analytics.ts";
import { slugify } from "./text.ts";

export type HypothesisStatus = "proposed" | "running" | "validated" | "invalidated" | "paused";
export type CampaignStatus = "draft" | "active" | "completed" | "archived";

export interface Hypothesis {
  status: HypothesisStatus;
  metricKey: MetricKey;
  baseline: number | null;
  target: number;
  current: number | null;
  startedAt?: string | null;
}

const HYPOTHESIS_MOVES: Record<HypothesisStatus, HypothesisStatus[]> = {
  proposed: ["running"],
  running: ["paused", "validated", "invalidated"],
  paused: ["running", "validated", "invalidated"],
  validated: ["running"], // re-open
  invalidated: ["running"], // re-open
};

const CAMPAIGN_MOVES: Record<CampaignStatus, CampaignStatus[]> = {
  draft: ["active", "archived"],
  active: ["completed", "draft"],
  completed: ["active", "archived"],
  archived: ["draft"],
};

export function canMoveHypothesis(from: HypothesisStatus, to: HypothesisStatus): boolean {
  return HYPOTHESIS_MOVES[from].includes(to);
}

export function canMoveCampaign(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_MOVES[from].includes(to);
}

/** Deciding requires a short note so the learning is written down. */
export function decideHypothesis(
  h: Pick<Hypothesis, "status">,
  outcome: "validated" | "invalidated",
  note: string,
): { ok: true; status: HypothesisStatus } | { ok: false; error: string } {
  if (!canMoveHypothesis(h.status, outcome)) return { ok: false, error: `A ${h.status} hypothesis can't be marked ${outcome}.` };
  if (note.trim().length < 3) return { ok: false, error: "Add a short note on what you learned." };
  return { ok: true, status: outcome };
}

/**
 * Progress from baseline to target, 0..1 (can exceed 1 when the target is beaten). Null when there is no
 * current value yet. Handles "lower is better" metrics and a missing baseline (treated as 0).
 */
export function progress(h: Pick<Hypothesis, "metricKey" | "baseline" | "target" | "current">): number | null {
  if (h.current === null) return null;
  if (h.baseline === null && LOWER_IS_BETTER.has(h.metricKey)) {
    // No starting point to measure from: report how close the current value is to the target.
    if (h.current <= h.target) return 1;
    return Math.round((h.target / h.current) * 1000) / 1000;
  }
  const base = h.baseline ?? 0;
  const span = h.target - base;
  if (span === 0) return h.current === h.target ? 1 : 0;
  const p = (h.current - base) / span;
  return Math.max(0, Math.round(p * 1000) / 1000);
}

export function targetMet(h: Pick<Hypothesis, "metricKey" | "target" | "current">): boolean {
  if (h.current === null) return false;
  return LOWER_IS_BETTER.has(h.metricKey) ? h.current <= h.target : h.current >= h.target;
}

/** A suggestion shown next to the Decide button; never applied automatically. */
export function suggestOutcome(
  h: Hypothesis,
  opts: { now: Date; minDays?: number; sampleSize: number; minSample?: number },
): "validated" | "invalidated" | "keep_running" {
  if (h.status !== "running") return "keep_running";
  const minSample = opts.minSample ?? 100;
  if (opts.sampleSize < minSample) return "keep_running";
  if (targetMet(h)) return "validated";
  const started = h.startedAt ? Date.parse(h.startedAt) : NaN;
  const days = Number.isNaN(started) ? 0 : (opts.now.getTime() - started) / 86_400_000;
  return days >= (opts.minDays ?? 28) ? "invalidated" : "keep_running";
}

/** The utm_campaign value for a campaign name, unique within the workspace (suffix -2, -3, ...). */
export function campaignUtm(name: string, taken: Iterable<string>): string {
  const base = slugify(name, 48) || "campaign";
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}
