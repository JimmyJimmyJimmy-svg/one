/**
 * Catalogue card status for one connection (design B m2, m12). Pure, server-safe. src/index.tsx builds the
 * catalogue's `connections` prop with this: the card says "synced 5 minutes ago" / "never synced" (not "last used"),
 * and test data gets a badge instead of a pile of brackets.
 */
import type { ConnectionStatusView } from "../Catalogue.tsx";
import { accountName, syncedLine } from "./wording.ts";

export function cardStatus(c: {
  id: string; provider: string; status: string; statusReason: string | null; account: string | null; label: string;
  providerName: string; sandbox: boolean; lastSyncedAt: string | null;
}, base: string, now = Date.now()): ConnectionStatusView {
  const status = c.status === "needs_attention" ? "needs_attention" : c.status === "paused" ? "paused" : "connected";
  const account = accountName(c.account ?? (c.label !== c.providerName ? c.label : null), c.sandbox);
  const detail = status === "needs_attention" ? (c.statusReason ?? "Needs attention. Open it to see why.")
    : status === "paused" ? "Paused. Nothing is syncing."
    : syncedLine(account, c.lastSyncedAt, now);
  return { provider: c.provider, status, detail, href: `${base}/connections/${c.id}`, sandbox: c.sandbox };
}

/** The workspace Telegram bot (contract 1.3.8 telegram.status()) as a connected card; "Manage" opens connect/telegram. */
export function telegramCard(botUsername: string | null, base: string): ConnectionStatusView {
  return { provider: "telegram", status: "connected", detail: botUsername ? `Connected as @${botUsername}` : "Connected", href: `${base}/connect/telegram` };
}
