/**
 * Pipeline / stage state machine + board ordering + pipeline maths.
 * Pure: no DB, no clock (callers pass `now`), no core imports.
 */

export type StageKind = "open" | "won" | "lost";
export type DealStatus = StageKind;

export interface Stage {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  probability: number; // 0..100
  kind: StageKind;
  rotDays?: number | null;
}

export interface DealState {
  id: string;
  pipelineId: string;
  stageId: string;
  status: DealStatus;
  amountMinor: number | null;
  currency: string;
  ownerId?: string | null;
  companyId?: string | null;
  primaryContactId?: string | null;
  title?: string;
  lostReason: string | null;
  stageEnteredAt: Date;
  closedAt: Date | null;
}

export interface StageHistoryEntry {
  dealId: string;
  fromStageId: string | null;
  toStageId: string;
  changedBy: string | null;
  changedAt: Date;
}

/** Typed so the server publishes them without casts: payload field names must match the declared crm.* events (server/events.ts). */
export type DomainEvent =
  | { type: "crm.deal.stage_changed"; payload: { dealId: string; fromStageId: string | null; toStageId: string; toStageKind: "open" | "won" | "lost" } }
  | { type: "crm.deal.won"; payload: { dealId: string; companyId: string | null; primaryContactId: string | null; amountCents: number | null; currency: string; title: string | null; ownerId: string | null } }
  | { type: "crm.deal.lost"; payload: { dealId: string; lostReason: string | null } };

export type MoveError =
  | "stage_not_found"
  | "stage_in_other_pipeline"
  | "same_stage"
  | "lost_reason_required"
  | "pipeline_has_no_open_stage"
  | "pipeline_invalid";

export type Result<T, E extends string = string> = { ok: true; value: T } | { ok: false; error: E };

/** A pipeline is valid when it has ≥1 open, exactly one won and exactly one lost stage, unique positions. */
export function validatePipeline(stages: Stage[]): Result<true, "no_stages" | "need_open_stage" | "need_one_won" | "need_one_lost" | "duplicate_position" | "bad_probability"> {
  if (stages.length === 0) return { ok: false, error: "no_stages" };
  const count = (k: StageKind) => stages.filter((s) => s.kind === k).length;
  if (count("open") < 1) return { ok: false, error: "need_open_stage" };
  if (count("won") !== 1) return { ok: false, error: "need_one_won" };
  if (count("lost") !== 1) return { ok: false, error: "need_one_lost" };
  if (new Set(stages.map((s) => s.position)).size !== stages.length) return { ok: false, error: "duplicate_position" };
  if (stages.some((s) => !Number.isFinite(s.probability) || s.probability < 0 || s.probability > 100)) return { ok: false, error: "bad_probability" };
  return { ok: true, value: true };
}

export function orderedStages(stages: Stage[]): Stage[] {
  return [...stages].sort((a, b) => a.position - b.position);
}

/** Stage a new deal lands in when none is given: first open stage by position. */
export function defaultStage(stages: Stage[]): Stage | undefined {
  return orderedStages(stages).find((s) => s.kind === "open");
}

export interface MoveInput {
  deal: DealState;
  toStageId: string;
  stages: Stage[]; // all stages of the deal's pipeline
  actorId: string | null;
  now: Date;
  lostReason?: string | null;
}

export interface MoveOutput {
  deal: DealState;
  history: StageHistoryEntry;
  events: DomainEvent[];
}

/**
 * Move a deal to another stage of the same pipeline.
 * Rules: entering `lost` needs a non-empty reason; entering won/lost sets closedAt; leaving won/lost to an open
 * stage reopens (closedAt + lostReason cleared). Emits stage_changed always, plus won/lost on entry.
 */
export function moveDeal(input: MoveInput): Result<MoveOutput, MoveError> {
  const { deal, toStageId, stages, actorId, now } = input;
  const to = stages.find((s) => s.id === toStageId);
  if (!to) return { ok: false, error: "stage_not_found" };
  if (to.pipelineId !== deal.pipelineId) return { ok: false, error: "stage_in_other_pipeline" };
  if (to.id === deal.stageId) return { ok: false, error: "same_stage" };
  const reason = input.lostReason?.trim() || null;
  if (to.kind === "lost" && !reason) return { ok: false, error: "lost_reason_required" };

  const next: DealState = {
    ...deal,
    stageId: to.id,
    status: to.kind,
    stageEnteredAt: now,
    closedAt: to.kind === "open" ? null : now,
    lostReason: to.kind === "lost" ? reason : null,
  };
  const history: StageHistoryEntry = { dealId: deal.id, fromStageId: deal.stageId, toStageId: to.id, changedBy: actorId, changedAt: now };
  const events: DomainEvent[] = [
    { type: "crm.deal.stage_changed", payload: { dealId: deal.id, fromStageId: deal.stageId, toStageId: to.id, toStageKind: to.kind } },
  ];
  if (to.kind === "won") {
    events.push({
      type: "crm.deal.won",
      payload: {
        dealId: deal.id, companyId: deal.companyId ?? null, primaryContactId: deal.primaryContactId ?? null,
        amountCents: deal.amountMinor, currency: deal.currency, title: deal.title ?? null, ownerId: deal.ownerId ?? null,
      },
    });
  } else if (to.kind === "lost") {
    events.push({ type: "crm.deal.lost", payload: { dealId: deal.id, lostReason: reason } });
  }
  return { ok: true, value: { deal: next, history, events } };
}

/**
 * Move a deal into another pipeline: lands in the target's first open stage unless a stage is given.
 * Status is reset by the stage it lands in.
 */
export function changePipeline(
  deal: DealState, targetStages: Stage[], actorId: string | null, now: Date, toStageId?: string,
): Result<MoveOutput, MoveError> {
  if (targetStages.length === 0 || !validatePipeline(targetStages).ok) return { ok: false, error: "pipeline_invalid" };
  const target = toStageId ? targetStages.find((s) => s.id === toStageId) : defaultStage(targetStages);
  if (!target) return { ok: false, error: toStageId ? "stage_not_found" : "pipeline_has_no_open_stage" };
  if (target.kind === "lost") return { ok: false, error: "lost_reason_required" };
  return moveDeal({ deal: { ...deal, pipelineId: target.pipelineId }, toStageId: target.id, stages: targetStages, actorId, now });
}

// ── Board ordering (fractional index) ────────────────────────────────────────────────────────────

const MIN_GAP = 1e-9;

/** Position for a card dropped between `before` and `after` (either may be null = list edge). */
export function positionBetween(before: number | null, after: number | null): number {
  if (before === null && after === null) return 1024;
  if (before === null) return (after as number) - 1024;
  if (after === null) return before + 1024;
  if (after < before) throw new RangeError("after must be >= before");
  return before + (after - before) / 2;
}

/** True when neighbours got too close for float midpoints: caller should renumber the column. */
export function needsRebalance(sortedPositions: number[]): boolean {
  for (let i = 1; i < sortedPositions.length; i++) {
    if ((sortedPositions[i] as number) - (sortedPositions[i - 1] as number) < MIN_GAP) return true;
  }
  return false;
}

/** Evenly renumbered positions keeping current order. */
export function rebalance<T extends { id: string; boardPosition: number }>(cards: T[]): { id: string; boardPosition: number }[] {
  return [...cards].sort((a, b) => a.boardPosition - b.boardPosition).map((c, i) => ({ id: c.id, boardPosition: (i + 1) * 1024 }));
}

// ── Pipeline maths ───────────────────────────────────────────────────────────────────────────────

export interface StageTotals {
  stageId: string;
  count: number;
  totalMinor: number;
  weightedMinor: number; // round(total * probability / 100)
}

/** Per-stage counts and totals in one currency (deals in other currencies are listed in `skippedCurrency`). */
export function stageTotals(stages: Stage[], deals: Pick<DealState, "id" | "stageId" | "amountMinor" | "currency">[], currency: string) {
  const byStage = new Map<string, StageTotals>();
  for (const s of orderedStages(stages)) byStage.set(s.id, { stageId: s.id, count: 0, totalMinor: 0, weightedMinor: 0 });
  const prob = new Map(stages.map((s) => [s.id, s.probability]));
  const skippedCurrency: string[] = [];
  for (const d of deals) {
    const t = byStage.get(d.stageId);
    if (!t) continue;
    t.count++;
    if (d.amountMinor == null) continue;
    if (d.currency !== currency) { skippedCurrency.push(d.id); continue; }
    t.totalMinor += d.amountMinor;
    t.weightedMinor += Math.round((d.amountMinor * (prob.get(d.stageId) ?? 0)) / 100);
  }
  return { stages: [...byStage.values()], skippedCurrency };
}

const DAY_MS = 86_400_000;

/** Deal is idle ("rotting") when it sat in an open stage longer than the stage's rot_days without activity. */
export function isIdle(deal: Pick<DealState, "status" | "stageEnteredAt">, stage: Pick<Stage, "rotDays">, lastActivityAt: Date | null, now: Date): boolean {
  if (deal.status !== "open" || !stage.rotDays || stage.rotDays <= 0) return false;
  const since = lastActivityAt && lastActivityAt > deal.stageEnteredAt ? lastActivityAt : deal.stageEnteredAt;
  return now.getTime() - since.getTime() > stage.rotDays * DAY_MS;
}

/** Win rate over deals closed in the window: won / (won + lost). null when nothing closed. */
export function winRate(deals: Pick<DealState, "status" | "closedAt">[], from: Date, to: Date): number | null {
  let won = 0, lost = 0;
  for (const d of deals) {
    if (!d.closedAt || d.closedAt < from || d.closedAt > to) continue;
    if (d.status === "won") won++;
    else if (d.status === "lost") lost++;
  }
  return won + lost === 0 ? null : won / (won + lost);
}

/** Mean days from created to won, over won deals closed in the window. */
export function averageCycleDays(deals: { status: DealStatus; createdAt: Date; closedAt: Date | null }[], from: Date, to: Date): number | null {
  const won = deals.filter((d) => d.status === "won" && d.closedAt && d.closedAt >= from && d.closedAt <= to);
  if (won.length === 0) return null;
  const sum = won.reduce((acc, d) => acc + ((d.closedAt as Date).getTime() - d.createdAt.getTime()), 0);
  return sum / won.length / DAY_MS;
}

/**
 * Stage conversion from history: for each stage, how many distinct deals ever reached it, and the share of those
 * that later reached any stage positioned after it (or the won stage).
 */
export function stageConversion(stages: Stage[], history: StageHistoryEntry[], initialStageByDeal: Map<string, string>) {
  const ordered = orderedStages(stages).filter((s) => s.kind !== "lost");
  const pos = new Map(ordered.map((s, i) => [s.id, i]));
  const maxReached = new Map<string, number>();
  const reach = (dealId: string, stageId: string) => {
    const p = pos.get(stageId);
    if (p === undefined) return;
    maxReached.set(dealId, Math.max(maxReached.get(dealId) ?? -1, p));
  };
  for (const [dealId, stageId] of initialStageByDeal) reach(dealId, stageId);
  for (const h of history) reach(h.dealId, h.toStageId);
  return ordered.map((s, i) => {
    let reached = 0, advanced = 0;
    for (const m of maxReached.values()) {
      if (m >= i) reached++;
      if (m > i) advanced++;
    }
    return { stageId: s.id, reached, advanced, rate: reached === 0 || s.kind === "won" ? null : advanced / reached };
  });
}

/** What the stage bar shows: the stage being moved to counts as current while the move is in flight. */
export function stageView<S extends { id: string; kind: string }>(stages: S[], stageId: string, pending: S | null) {
  const shownId = pending?.id ?? stageId;
  const current = stages.findIndex((s) => s.id === shownId);
  return {
    shownId, current, currentKind: stages[current]?.kind,
    open: stages.filter((s) => s.kind === "open"),
    won: stages.find((s) => s.kind === "won"),
    lostStage: stages.find((s) => s.kind === "lost"),
  };
}
