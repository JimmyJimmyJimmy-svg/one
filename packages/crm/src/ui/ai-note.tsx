import { AIGateClosedError } from "@one/contract";
import { AiComingNote } from "@one/ui";

/**
 * Why an AI feature is unavailable, in the platform's one wording (core @one/ui AiNote, parent adjudication
 * 2026-11-28 14:28Z): no plan -> "<what> is an AI feature, coming to paid plans. Ask to be notified";
 * today's allowance used up -> the AI gate's own daily_limit text (not a plan message).
 * ctx.ai.isEnabled() is false in both cases, so pages read the state with aiState() (server/perm.ts).
 */
export type AiState = "on" | "plan" | "daily_limit";
export const AI_DAILY_LIMIT_TEXT = new AIGateClosedError("crm", "daily_limit").message;

export function AiUnavailable({ state, what, ws, className }: { state: AiState; what?: string; ws: string; className?: string }) {
  if (state === "on") return null;
  if (state === "daily_limit") return <p className={className ?? "text-sm text-muted"} data-ai-daily-limit="">{AI_DAILY_LIMIT_TEXT}</p>;
  return <AiComingNote what={what} workspaceSlug={ws} className={className} />;
}
