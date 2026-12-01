import "server-only";
import { rememberStartCode } from "./telegram";
import type { Integrations, AIGate, Settings } from "@one/contract";
import { sql } from "../db";
import { emailProvider } from "./email";
import { testPayments } from "./payments";
import { idempotencyUsed, markIdempotency } from "../ratelimit";

async function outbox(workspaceId: string, channel: "sms" | "telegram", recipient: string, body: string, status: "sent" | "suppressed" | "failed", error?: string, providerId?: string) {
  await sql()`insert into one.outbox (workspace_id, channel, recipient, body, status, error, provider_id)
    values (${workspaceId}, ${channel}, ${recipient}, ${body}, ${status}, ${error ?? null}, ${providerId ?? null})`;
}

/**
 * Provider registry for one workspace. v0 adapters:
 *  email      Resend (real; staging allow-list)            sms        test adapter (records to outbox only)
 *  telegram   Bot API with the workspace's bot token (real) payments   stub (no live charges)
 *  enrichment AI research through the AI gate (real when gate open); data vendors = stub
 */
/** personId: the signed-in person for sendAs "me" (null in jobs, event handlers and agent contexts). */
export function integrationsFor(workspaceId: string, moduleId: string, coreSettings: Settings, ai: AIGate, personId: string | null = null): Integrations {
  const botUsername = async (): Promise<string | null> => {
    const token = await coreSettings.get<string>("telegram_bot_token");
    if (!token) return null;
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`).then((x) => x.json() as Promise<{ result?: { username?: string } }>).catch(() => null);
    return r?.result?.username ?? null;
  };
  return {
    email: emailProvider(workspaceId, moduleId, personId),
    sms: {
      async send({ to, body, idempotencyKey }) {
        const idem = idempotencyKey ? `sms:${workspaceId}:${idempotencyKey}` : null;
        if (idem && (await idempotencyUsed(idem))) return { ok: true, status: "suppressed", error: "duplicate" };
        await outbox(workspaceId, "sms", to, body, "suppressed");
        if (idem) await markIdempotency(idem);
        return { ok: true, status: "suppressed" };
      },
    },
    telegram: {
      botUsername,
      // 1.3.8: actor-bound versions are added in buildContext (context.ts withTelegramAdmin); without an actor: read only.
      async status() {
        const token = await coreSettings.get<string>("telegram_bot_token");
        const user = await coreSettings.get<string>("telegram_bot_username").catch(() => undefined);
        return { connected: typeof token === "string" && !!token, botUsername: typeof user === "string" && user ? user : null, canEdit: false };
      },
      async setToken() {
        throw new Error("Only a person who can change settings can connect a bot.");
      },
      async startLink(token: string) {
        const bot = await botUsername();
        if (!bot) return null;
        return `https://t.me/${bot}?start=${await rememberStartCode(workspaceId, moduleId, token)}`;
      },
      async send({ chatId, text, idempotencyKey }) {
        const idem = idempotencyKey ? `tg:${workspaceId}:${idempotencyKey}` : null;
        if (idem && (await idempotencyUsed(idem))) return { ok: true, status: "suppressed", error: "duplicate" };
        const token = await coreSettings.get<string>("telegram_bot_token");
        if (!token) {
          await outbox(workspaceId, "telegram", chatId, text, "failed", "No Telegram bot token set in Settings");
          return { ok: false, status: "failed", error: "No Telegram bot token set in Settings" };
        }
        try {
          const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text }),
          });
          const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: { message_id?: number }; description?: string } | null;
          const ok = !!j?.ok;
          await outbox(workspaceId, "telegram", chatId, text, ok ? "sent" : "failed", ok ? undefined : j?.description, j?.result?.message_id?.toString());
          if (ok && idem) await markIdempotency(idem);
          return ok ? { ok, status: "sent", id: j?.result?.message_id?.toString() } : { ok, status: "failed", error: j?.description };
        } catch (e) {
          await outbox(workspaceId, "telegram", chatId, text, "failed", (e as Error).message);
          return { ok: false, status: "failed", error: (e as Error).message };
        }
      },
    },
    payments: testPayments(workspaceId, moduleId),
    enrichment: {
      async enrichCompany(input) {
        if (!(await ai.isEnabled("core.enrichment"))) return { fields: {}, sources: [], method: "none" };
        const r = await ai.complete({
          feature: "core.enrichment",
          system: "You research companies from public knowledge. Reply with compact JSON only: {\"fields\":{...},\"sources\":[...]}. Use keys: website, industry, size, location, description. Leave unknown keys out. Never invent facts.",
          messages: [{ role: "user", content: JSON.stringify(input) }],
          maxTokens: 600,
        });
        return parseEnrichment(r.text);
      },
      async enrichPerson(input) {
        if (!(await ai.isEnabled("core.enrichment"))) return { fields: {}, sources: [], method: "none" };
        const r = await ai.complete({
          feature: "core.enrichment",
          system: "You research professional public profiles. Reply with compact JSON only: {\"fields\":{...},\"sources\":[...]}. Keys: title, company, location, linkedin. Leave unknown keys out. Never invent facts.",
          messages: [{ role: "user", content: JSON.stringify(input) }],
          maxTokens: 600,
        });
        return parseEnrichment(r.text);
      },
    },
  };
}

function parseEnrichment(text: string) {
  try {
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { fields?: Record<string, string>; sources?: string[] };
    return { fields: j.fields ?? {}, sources: j.sources ?? [], method: "ai_research" as const };
  } catch {
    return { fields: {}, sources: [], method: "ai_research" as const };
  }
}
