/**
 * How Marketing says an AI helper is unavailable (core C9 wall 2026-11-28 17:56Z; parent adjudication 14:28Z).
 * "off" (workspace without AI) uses core's one wording, AiComingNote from @one/ui ("... coming to paid plans" +
 * "Ask to be notified"). "limit" (today's allowance used) keeps the AI gate's own reason text. No plan names here.
 * Safe in client components: only a type import from the contract.
 */
import type { ModuleContext } from "@one/contract";
import { AiComingNote } from "@one/ui";
import type { ReactNode } from "react";

/** false = AI on; "limit" = today's allowance used (a paying workspace must not read "coming"); "off" = no AI. */
export type AiState = false | "off" | "limit";

/** Same text the AI gate gives for reason daily_limit (contract AIGateClosedError). */
export const AI_LIMIT_TEXT = "This workspace has used today's AI allowance. AI features turn back on at 00:00 UTC.";

export async function aiState(ctx: ModuleContext, feature: string): Promise<AiState> {
  if (await ctx.ai.isEnabled(feature)) return false;
  return ctx.ai.require(feature).then(() => false as const, (e: { code?: string; name?: string; reason?: string }) =>
    (e?.code === "AI_GATE_CLOSED" || e?.name === "AIGateClosedError") && e.reason === "daily_limit" ? "limit" as const : "off" as const);
}

/** Inline panel shown where an AI helper would be. `what` names the helper; `extra` is an optional plain next step. */
export function AiUnavailable({ state, what, slug, extra }: { state: "off" | "limit"; what: string; slug: string; extra?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-[16px] bg-subtle py-3 pl-4 pr-3 text-sm text-muted" data-testid="ai-closed" data-ai-state={state}>
      {state === "limit"
        ? <p><span className="font-medium text-fg">{what}</span> · {AI_LIMIT_TEXT}</p>
        : <AiComingNote what={what} workspaceSlug={slug} />}
      {extra ? <p>{extra}</p> : null}
    </div>
  );
}
