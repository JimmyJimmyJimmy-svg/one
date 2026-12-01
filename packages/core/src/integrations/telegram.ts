import "server-only";
import { createHmac } from "node:crypto";
import { config } from "../env";
import { settingsFor } from "../services";
import { sql } from "../db";
import { onceForReceipt, publishInbound } from "./inbound";
import { safeEqual, telegramStartToken } from "../webhook-sig";

/** Per-workspace secret Telegram echoes in X-Telegram-Bot-Api-Secret-Token. */
export function telegramSecret(workspaceId: string, botToken: string): string {
  // Bound to the bot: a replaced bot's old webhook stops authenticating.
  return createHmac("sha256", config.secretKey()).update(`telegram|${workspaceId}|${botToken}`).digest("hex").slice(0, 48);
}

/**
 * Called by Settings after the workspace's bot token is saved or cleared: points the bot's webhook at
 * /api/core/inbound/telegram/<workspaceId> (or removes it). Never throws; returns a user-showable error.
 * Telegram must be able to reach the app URL (a staging deployment behind sign-in protection can't receive updates).
 */
export async function registerTelegramWebhook(workspaceId: string, previousToken?: string | null): Promise<{ ok: boolean; error?: string; botUsername?: string | null }> {
  try {
    const token = await settingsFor(workspaceId, "core").get<string>("telegram_bot_token");
    if (previousToken && previousToken !== token) await fetch(`https://api.telegram.org/bot${previousToken}/deleteWebhook`, { method: "POST" }).catch(() => undefined);
    if (!token) return { ok: true, botUsername: null };
    const me = (await fetch(`https://api.telegram.org/bot${token}/getMe`).then((r) => r.json()).catch(() => null)) as { ok?: boolean; result?: { username?: string } } | null;
    if (!me?.ok) return { ok: false, error: "Telegram didn't accept that bot token. Check it in @BotFather." };
    const url = `${config.appUrl()}/api/core/inbound/telegram/${workspaceId}`;
    const set = (await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, secret_token: telegramSecret(workspaceId, token), allowed_updates: ["message"], drop_pending_updates: true }),
    }).then((r) => r.json()).catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (!set?.ok) return { ok: false, botUsername: me.result?.username ?? null, error: `Bot connected for sending, but replies can't be received yet: ${set?.description ?? "Telegram could not reach this app"}.` };
    return { ok: true, botUsername: me.result?.username ?? null };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

type TgUpdate = {
  update_id?: number;
  message?: { message_id: number; date?: number; text?: string; caption?: string; chat?: { id: number | string }; from?: { id: number; username?: string; first_name?: string } };
};

/** Short code for a module's Telegram start token: "t" + 24 hex (fits Telegram's 64-char start payload). */
export function startCode(workspaceId: string, moduleId: string, token: string): string {
  return "t" + createHmac("sha256", config.secretKey()).update(`tgstart|${workspaceId}|${moduleId}|${token}`).digest("hex").slice(0, 24);
}
export async function rememberStartCode(workspaceId: string, moduleId: string, token: string): Promise<string> {
  const code = startCode(workspaceId, moduleId, token);
  await sql()`insert into one.inbound_addresses (code, workspace_id, module_id, token) values (${code}, ${workspaceId}, ${moduleId}, ${token})
    on conflict (code) do nothing`;
  return code;
}
/** Resolve a /start payload: a core start code -> (token, module); anything else -> raw text, module null (untrusted). */
export async function resolveStartPayload(workspaceId: string, raw: string | null): Promise<{ token: string | null; module: string | null }> {
  if (!raw) return { token: null, module: null };
  if (/^t[a-f0-9]{24}$/.test(raw)) {
    const [row] = await sql()<{ token: string; module_id: string }[]>`select token, module_id from one.inbound_addresses where code = ${raw} and workspace_id = ${workspaceId}`;
    if (row) return { token: row.token, module: row.module_id };
  }
  return { token: raw, module: null };
}

/** Webhook body -> core.channel.inbound. Returns HTTP status. "/start <token>" carries the module's token. */
export async function handleTelegramUpdate(workspaceId: string, headers: Headers, update: TgUpdate): Promise<number> {
  const got = headers.get("x-telegram-bot-api-secret-token") ?? "";
  const token = await settingsFor(workspaceId, "core").get<string>("telegram_bot_token").catch(() => undefined);
  if (!token || !safeEqual(got, telegramSecret(workspaceId, token))) return 401;
  const m = update.message;
  const chat = m?.chat;
  if (!m || !chat || update.update_id == null) return 200; // ignore non-message updates
  await onceForReceipt(`telegram:${workspaceId}`, String(update.update_id), async () => {
  const text = (m.text ?? m.caption ?? "").slice(0, 10_000);
  const start = await resolveStartPayload(workspaceId, telegramStartToken(text));
  await publishInbound(workspaceId, {
    channel: "telegram",
    module: start.module,
    from: m.from?.username ? `@${m.from.username}` : String(m.from?.id ?? chat.id),
    to: "telegram",
    token: start.token,
    subject: null,
    text,
    html: null,
    headers: {},
    providerId: `${chat.id}:${m.message_id}`,
    chatId: String(chat.id),
    receivedAt: new Date((m.date ?? Date.now() / 1000) * 1000).toISOString(),
  });
  });
  return 200;
}
