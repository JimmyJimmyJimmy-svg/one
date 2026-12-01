/**
 * GET/POST/DELETE telegram: the workspace Telegram bot card (owner 2026-11-29; contract 1.3.8). Core keeps the token,
 * checks who may change it (core.settings.manage, people only), validates it with Telegram and audits. We never read,
 * log or return the token. Core's refusals (plain Error / AdminError) are user-facing messages; anything else is
 * rethrown so the api's generic handler hides it.
 */
import type { ModuleContext } from "@one/contract";
import { HttpError } from "./service.ts";

export async function telegramRoute(ctx: Pick<ModuleContext, "integrations">, method: "GET" | "POST" | "DELETE", body: Record<string, unknown>) {
  const tg = ctx.integrations.telegram;
  if (method === "GET") return tg.status();
  const token = method === "POST" ? (typeof body.token === "string" ? body.token.trim() : "") : null;
  if (method === "POST" && !token) throw new HttpError(400, "Paste the bot token to continue.");
  try {
    return await tg.setToken(token);
  } catch (e) {
    const name = (e as Error)?.name;
    if ((e as { code?: string })?.code || (name !== "Error" && name !== "AdminError")) throw e;
    throw new HttpError(400, (e as Error).message || "Telegram could not be connected. Try again.");
  }
}
