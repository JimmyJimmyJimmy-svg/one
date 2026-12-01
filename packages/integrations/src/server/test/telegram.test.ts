import { test } from "node:test";
import assert from "node:assert/strict";
import { telegramRoute } from "../telegram.ts";
import { HttpError } from "../service.ts";
import { catalogueEntry } from "../../catalogue.ts";
import { telegramCard } from "../../ui/connect/card.ts";

// Owner 2026-11-29: Telegram is a normal catalogue card; core (contract 1.3.8) keeps the token and checks permission.
function ctxWith(setToken: (t: string | null) => Promise<{ botUsername: string | null; warning?: string }>, calls: (string | null)[] = []) {
  return {
    integrations: { telegram: {
      status: async () => ({ connected: true, botUsername: "acme_bot", canEdit: true }),
      setToken: async (t: string | null) => { calls.push(t); return setToken(t); },
    } },
  } as any;
}

test("telegram card: catalogue entry connects here, no Settings > Integrations left", () => {
  const e = catalogueEntry("telegram")!;
  assert.equal(e.auth, "bot_token");
  assert.equal(e.availability, "available");
  assert.doesNotMatch(e.connectHelp ?? "", /Settings/);
  assert.deepEqual(telegramCard("acme_bot", "/w/a/integrations"), { provider: "telegram", status: "connected", detail: "Connected as @acme_bot", href: "/w/a/integrations/connect/telegram" });
  assert.equal(telegramCard(null, "/b").detail, "Connected");
});

test("telegram route: status, save (trimmed), remove, core's refusal shown, other errors passed on", async () => {
  const calls: (string | null)[] = [];
  const ok = ctxWith(async (t) => ({ botUsername: t ? "acme_bot" : null }), calls);
  assert.deepEqual(await telegramRoute(ok, "GET", {}), { connected: true, botUsername: "acme_bot", canEdit: true });
  assert.deepEqual(await telegramRoute(ok, "POST", { token: "  123456:abcdefghijklmnopqrstuvwxyz  " }), { botUsername: "acme_bot" });
  assert.deepEqual(await telegramRoute(ok, "DELETE", {}), { botUsername: null });
  assert.deepEqual(calls, ["123456:abcdefghijklmnopqrstuvwxyz", null]);

  await assert.rejects(telegramRoute(ok, "POST", { token: "  " }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(telegramRoute(ok, "POST", { token: 42 }), (e) => e instanceof HttpError && e.status === 400);
  assert.equal(calls.length, 2, "empty token never reaches core");

  class AdminError extends Error { constructor(m: string) { super(m); this.name = "AdminError"; } }
  await assert.rejects(telegramRoute(ctxWith(async () => { throw new AdminError("That doesn't look like a bot token."); }), "POST", { token: "nope" }),
    (e) => e instanceof HttpError && e.status === 400 && e.message === "That doesn't look like a bot token.");
  await assert.rejects(telegramRoute(ctxWith(async () => { throw new Error("Only a person who can change settings can connect a bot."); }), "POST", { token: "x" }),
    (e) => e instanceof HttpError && e.status === 400);
  // Permission refusals keep their code (api answers 403); unknown errors are not turned into user messages.
  const denied = Object.assign(new Error("Missing permission: core.settings.manage"), { code: "PERMISSION_DENIED" });
  await assert.rejects(telegramRoute(ctxWith(async () => { throw denied; }), "POST", { token: "x" }), (e) => e === denied);
  class PostgresError extends Error { constructor(m: string) { super(m); this.name = "PostgresError"; } }
  await assert.rejects(telegramRoute(ctxWith(async () => { throw new PostgresError("relation detail"); }), "POST", { token: "x" }), (e) => !(e instanceof HttpError));
});
