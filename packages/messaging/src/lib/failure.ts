/**
 * What a person sees when an agent run fails. Pure (no imports) so it is unit-tested with node --test.
 * Matched by the contract errors' `code`/`name`, never `instanceof`: the contract can be bundled more than once (core
 * and module chunks), and then `instanceof` misses. Checker 7: a used-up daily allowance read "Something went wrong".
 */
export const ALLOWANCE_USED = "This workspace has used today's AI allowance. AI turns back on at 00:00 UTC.";

/**
 * The lasting note under a message that mentioned an agent while AI is off (free workspace; checker 11 MAJOR 2: a 7 s
 * toast alone read as the agent ignoring you). Starts with the agent's name so it is shown as it is. `coming` =
 * @one/ui AI_COMING_TEXT. Nothing is queued: the agent will not answer this message later either.
 */
export const aiOffRunText = (name: string, coming: string) => `${name} can't reply yet. ${coming}`;
/** A run note that only says AI is off (not a fault): shown calm, with the "Ask to be notified" link. */
export const isAiComingNote = (error: string | null | undefined, coming: string) => !!error && error.endsWith(coming);

/** `coming`: the shared "AI is coming to paid plans" sentence (@one/ui AI_COMING_TEXT), passed in so this file stays import-free. */
export function runFailureText(e: unknown, paused: string, coming: string): string {
  const err = (e && typeof e === "object" ? e : {}) as { code?: unknown; name?: unknown; reason?: unknown; message?: unknown };
  const message = typeof err.message === "string" ? err.message : "";
  if (err.code === "AGENT_PAUSED" || err.name === "AgentPausedError") return paused;
  if (err.code === "AI_GATE_CLOSED" || err.name === "AIGateClosedError") {
    return err.reason === "daily_limit" ? ALLOWANCE_USED : coming;
  }
  if (/not configured/i.test(message)) return "AI isn't available on this server yet.";
  return "Something went wrong while replying.";
}

/** Why the AI gate is closed, from the error core's require() throws: "limit" (today's allowance used) or "off". */
export function gateReason(e: unknown): "limit" | "off" {
  const err = (e && typeof e === "object" ? e : {}) as { code?: unknown; name?: unknown; reason?: unknown };
  return (err.code === "AI_GATE_CLOSED" || err.name === "AIGateClosedError") && err.reason === "daily_limit" ? "limit" : "off";
}

/**
 * Toast for a refused AI feature (catch up), from the error message core returns. The used-up allowance is checked
 * first: its text also says "AI features", and a paying workspace must never be shown the paid-plan note
 * (checker 8 MAJOR B2). `coming` = the shared wording from @one/ui (AI_COMING_TEXT, AI_ASK_LABEL; checker 9 MAJOR 5).
 * null = not an AI-gate refusal.
 */
export function aiRefusal(message: string, what: string, coming: { text: string; ask: string }): { title: string; description: string } | null {
  if (/today's AI allowance|daily (AI )?limit|00:00 UTC/i.test(message)) return { title: "Today's AI allowance is used up", description: `${what} work again after 00:00 UTC.` };
  if (/not enabled|AI features are|paid plan/i.test(message)) return { title: coming.text, description: `Everything else in chat stays free. ${coming.ask} in Settings > AI.` };
  return null;
}
