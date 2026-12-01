import { test, expect } from "@playwright/test";
import { signUpWithWorkspace, simulate, outboxFor, uid, warmUp } from "./helpers";

test.describe.configure({ timeout: 300_000 });

type Ev = { type: string; module_id: string; payload: Record<string, unknown> };
const events = async (request: Parameters<typeof simulate>[0], workspace: string, type: string) =>
  ((await simulate(request, { kind: "events", workspace, type })).events as Ev[]);

test("W1 channels: reply -> inbound, delivery feedback, test payment page", async ({ page, request }) => {
  await warmUp(request, ["/signup", "/pay/test/pl_test_xxxxxxxxxxxxxxxx"]);
  const { slug } = await signUpWithWorkspace(page, { apps: [] });
  const to = `client-${uid()}@example.com`;
  const probe = await simulate(request, { kind: "probe", workspace: slug, to });
  expect(String(probe.replyAddress)).toMatch(/^r\+[a-f0-9]{24}@/);
  expect(String(probe.payUrl)).toContain("/pay/test/pl_test_");

  // Outbound email recorded with its Message-ID (staging is log-only).
  const out = await outboxFor(request, to);
  expect(out.some((m) => m.subject === "Probe")).toBeTruthy();

  // Reply to the reply address -> core.channel.inbound with the module's token.
  const r = await simulate(request, { kind: "inbound", workspace: slug, channel: "email", from: `Client <${to}>`, to: String(probe.replyAddress), subject: "Re: Probe", text: "Sounds good" });
  expect(r.ok).toBe(true);
  expect(String(r.token)).toMatch(/^probe-/);
  // Reply matched only by In-Reply-To (no reply address) also routes to this workspace.
  const r2 = await simulate(request, { kind: "inbound", workspace: slug, channel: "email", from: to, to: "someone@else.example.com", inReplyTo: String(probe.messageId), text: "Threaded" });
  expect(r2.ok).toBe(true);
  const inbound = await events(request, slug, "core.channel.inbound");
  expect(inbound.length).toBe(2);
  expect(inbound.map((e) => e.payload.from)).toContain(to);
  // Every inbound message names the module it belongs to (consumers filter on it).
  for (const e of inbound) expect((e.payload.headers as Record<string, string>)["x-one-module"]).toBe("core");

  // Delivery feedback -> core.email.delivery attributed to the sending module.
  await simulate(request, { kind: "delivery", messageId: String(probe.messageId), status: "bounced", detail: "mailbox full" });
  const del = await events(request, slug, "core.email.delivery");
  expect(del[0]?.payload).toMatchObject({ module: "core", status: "bounced", recipient: to, messageId: probe.messageId });

  // Hosted test payment page: pay -> core.payment.updated succeeded; a second submit is refused.
  await page.goto(String(probe.payUrl));
  await expect(page.getByText("Test mode")).toBeVisible();
  await expect(page.getByRole("heading", { name: "$42.00" })).toBeVisible();
  await page.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(page.getByText("Paid")).toBeVisible();
  const pay = await events(request, slug, "core.payment.updated");
  expect(pay[0]?.payload).toMatchObject({ status: "succeeded", amountCents: 4200, currency: "USD", module: "core", providerRef: probe.providerRef, metadata: { probe: "1" } });
  // Refund via simulator; failed after success is not an allowed transition.
  expect((await simulate(request, { kind: "payment", providerRef: String(probe.providerRef), status: "refunded" })).ok).toBe(true);
  expect((await simulate(request, { kind: "payment", providerRef: String(probe.providerRef), status: "failed" })).ok).toBe(false);
});

test("webhooks reject unsigned or unauthenticated calls", async ({ request }) => {
  expect((await request.post("/api/core/webhooks/resend", { data: { type: "email.delivered" } })).status()).toBe(401);
  expect((await request.post("/api/core/inbound/email", { data: { from: "a@b.c", to: ["x@y.test"] } })).status()).toBe(401);
  const ws = "00000000-0000-0000-0000-000000000000";
  expect((await request.post(`/api/core/inbound/telegram/${ws}`, { data: { update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: "/start x" } } })).status()).toBe(401);
  expect((await request.get("/pay/test/pl_test_doesnotexist000")).status()).toBe(404);
});

test("@mobile test pay page fits 390px", async ({ page, request }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: [] });
  const probe = await simulate(request, { kind: "probe", workspace: slug, to: `m-${uid()}@example.com` });
  await page.goto(String(probe.payUrl));
  await expect(page.getByRole("button", { name: "Pay now (test)" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
