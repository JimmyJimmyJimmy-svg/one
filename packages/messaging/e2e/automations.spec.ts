import { test, expect as baseExpect, type APIRequestContext, type Page } from "@playwright/test";
import { drainJobs, signIn, signUpWithWorkspace } from "../../../tests/helpers";

/**
 * Contract 1.2.1 in messaging: "Message an agent" (automation action) results, a paused agent in chat, and the AI team
 * page's channel picker + activity. Free workspace (AI off), so no model is called. The live part (a real delivery,
 * the agent's reply in its thread, the messaging.agent.replied record) runs only with ONE_AI_LIVE=1 on staging.
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

interface Person { id: string; name: string; kind: "user" | "agent" }

async function createAgent(page: Page, slug: string, name: string) {
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("What it does").fill("Follows up on new deals");
  await page.getByRole("button", { name: "Create agent" }).click();
  const msg = await page.getByText(/one_agent_\S+/).first().textContent({ timeout: 30_000 });
  const token = msg!.match(/one_agent_[^\s"'<]+/)![0];
  const { members } = (await (await page.request.get(`/api/w/${slug}/messaging/members`)).json()) as { members: Person[] };
  const agent = members.find((m) => m.kind === "agent" && m.name === name)!;
  expect(agent, "new agent is a chat member").toBeTruthy();
  return { id: agent.id, token };
}

async function agentApi(playwright: { request: { newContext: (o: object) => Promise<APIRequestContext> } }, baseURL: string | undefined, token: string) {
  return playwright.request.newContext({ baseURL, extraHTTPHeaders: { ...(process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {}), authorization: `Bearer ${token}` } });
}

test("message an agent: loop_refused, ai_off, paused; AI team channels + audit", async ({ page, playwright, baseURL }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const agent = await createAgent(page, slug, "Deal helper");

  // loop_refused: an AI agent's own call (a run messaging an agent) is refused before anything is posted.
  const asAgent = await agentApi(playwright, baseURL, agent.token);
  const loop = await asAgent.post(api(`agents/${agent.id}/automation-test`), { data: { text: "Ping" } });
  expect(loop.status(), await loop.text()).toBe(200);
  expect((await loop.json()).status).toBe("loop_refused");
  await asAgent.dispose();

  // ai_off (free plan): nothing posted, no Automations conversation.
  const off = await page.request.post(api(`agents/${agent.id}/automation-test`), { data: { text: "New deal: Acme, 5 seats. Please follow up." } });
  expect(off.status(), await off.text()).toBe(200);
  const offBody = await off.json();
  expect(offBody.status).toBe("ai_off");
  expect(offBody.message).toBe("Skipped: AI features are coming to paid plans, so the agent wasn't messaged.");
  const side = (await (await page.request.get(api("sidebar"))).json()) as { channels: { name: string }[] };
  expect(side.channels.some((c) => c.name.startsWith("Automations"))).toBe(false);

  // AI team page: add the agent to #random. The picker lists channels (not DMs), the save reports the change, the
  // channel shows who added it, and the audit log has the entry.
  await page.goto(`/w/${slug}/agents/${agent.id}`);
  const picker = page.getByTestId("agent-channels");
  await expect(picker.getByText("random")).toBeVisible();
  await expect(picker.getByText("general")).toBeVisible();
  await picker.getByLabel(/random/).check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Channels saved (1 added, 0 removed)")).toBeVisible();
  const ch = (await (await page.request.get(api(`agents/${agent.id}/channels`))).json()) as { channels: { name: string; member: boolean; canManage: boolean }[] };
  expect(ch.channels.find((c) => c.name === "random")).toMatchObject({ member: true, canManage: true });
  expect(ch.channels.find((c) => c.name === "general")?.member).toBe(false);
  // API: empty set removes it, then adding back reports one added.
  const same = await page.request.put(api(`agents/${agent.id}/channels`), { data: { channelIds: [] } });
  expect((await same.json()).removed.length).toBe(1);
  const back = await page.request.put(api(`agents/${agent.id}/channels`), { data: { channelIds: ch.channels.filter((c) => c.name === "random").map((c) => (c as unknown as { id: string }).id) } });
  expect(await back.json()).toMatchObject({ removed: [] });
  expect((await back.json()).added.length).toBe(1);
  await page.goto(`/w/${slug}/settings/activity`);
  await expect(page.getByText("agent channels set").first()).toBeVisible();

  // Pause it (AI team page), then: message_agent says paused, and a DM to it shows "<name> is paused" under the message.
  await page.goto(`/w/${slug}/agents/${agent.id}`);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Paused", { exact: true }).first()).toBeVisible();
  const paused = await page.request.post(api(`agents/${agent.id}/automation-test`), { data: { text: "Anything new?" } });
  expect(await paused.json()).toMatchObject({ status: "paused", message: expect.stringContaining("Deal helper is paused") });

  // Resume: chat mentions start runs again. The status badge is core's (a free workspace reads "Waiting for AI" since
  // core snapshot 18), so check the pause state itself: the Paused badge goes and the Pause button is back.
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(page.getByText("Paused", { exact: true })).toHaveCount(0);
});

/**
 * A paused agent in chat says so under the message, whatever the plan. Relies on core's member list carrying
 * Principal.paused (contract 1.2.1; core fixed 2026-11-28 10:40Z).
 */
test("paused agent in chat: the message says it is paused; AI team activity lists it", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const agent = await createAgent(page, slug, "Deal helper");
  await page.goto(`/w/${slug}/agents/${agent.id}`);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Paused", { exact: true }).first()).toBeVisible();
  const dm = await page.request.post(api("dm"), { data: { with: [agent.id] } });
  const { id: dmId } = (await dm.json()) as { id: string };
  await page.goto(`/w/${slug}/messaging/c/${dmId}`);
  const box = page.getByRole("textbox", { name: /message/i }).first();
  await box.fill("Can you check the Acme deal?");
  await box.press("Enter");
  await expect(page.getByRole("log").getByText("Deal helper is paused. Someone who manages AI agents can resume it on the AI team page.")).toBeVisible();
  // Not the AI-off toast: a paused agent is named as paused whatever the plan.
  await expect(page.getByText("AI features are coming to paid plans.")).toHaveCount(0);

  // Activity on the AI team page lists that run as failed, in the DM.
  await page.goto(`/w/${slug}/agents/${agent.id}`);
  const act = page.getByTestId("agent-activity");
  await expect(act.getByText(/DM with/)).toBeVisible();
  await expect(act.getByText("Failed")).toBeVisible();
  const items = (await (await page.request.get(api(`agents/${agent.id}/activity`))).json()) as { items: { status: string; url: string }[] };
  expect(items.items[0]).toMatchObject({ status: "failed" });
  expect(items.items[0]!.url).toContain(`/messaging/c/${dmId}`);

});

test("AI off: a DM to an agent leaves a lasting note; the agent's activity does not list it (C11)", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const agent = await createAgent(page, slug, "Quote helper");
  const dm = await page.request.post(api("dm"), { data: { with: [agent.id] } });
  const { id: dmId } = (await dm.json()) as { id: string };
  await page.goto(`/w/${slug}/messaging/c/${dmId}`);
  const box = page.getByRole("textbox", { name: /message/i }).first();
  await box.fill("Can you draft a quote?");
  await box.press("Enter");
  const note = page.getByRole("log").getByText("Quote helper can't reply yet. AI features are coming to paid plans.");
  await expect(note).toBeVisible();
  await page.waitForTimeout(8000); // past the toast
  await expect(note).toBeVisible();
  await expect(page.getByRole("log").getByRole("link", { name: "Ask to be notified" })).toHaveAttribute("href", `/w/${slug}/settings/ai`);
  const items = (await (await page.request.get(api(`agents/${agent.id}/activity`))).json()) as { items: unknown[] };
  expect(items.items).toHaveLength(0);
});

/** Staging (AI on in the demo workspace): a real delivery lands as a thread, the agent replies there, the event is recorded. */
test("live: automation message -> thread in Automations -> reply -> messaging.agent.replied", async ({ page }) => {
  test.skip(!process.env.ONE_AI_LIVE, "live AI test runs only with ONE_AI_LIVE=1");
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const api = (p: string) => `/api/w/demo/messaging/${p}`;
  const { members } = (await (await page.request.get(api("members"))).json()) as { members: Person[] };
  const agent = members.find((m) => m.kind === "agent")!;
  expect(agent, "demo workspace has an agent").toBeTruthy();
  const marker = `auto-${Date.now().toString(36)}`;
  const correlationId = `e2e-${marker}`;
  const r = await page.request.post(api(`agents/${agent.id}/automation-test`), { data: { text: `Reply with one short sentence that includes the word ${marker}.`, correlationId } });
  expect(r.status(), await r.text()).toBe(201);
  const sent = (await r.json()) as { status: string; runId: string; conversationId: string; messageId: string; url: string };
  expect(sent.status).toBe("sent");
  expect(sent.url).toContain(`/t/${sent.messageId}`);
  // Same correlation id again: the first delivery, nothing new.
  const again = await (await page.request.post(api(`agents/${agent.id}/automation-test`), { data: { text: "duplicate", correlationId } })).json();
  expect(again).toMatchObject({ status: "sent", runId: sent.runId, messageId: sent.messageId });

  let state: { status: string; replied: { status: string } | null } | undefined;
  for (let i = 0; i < 24; i++) {
    await drainJobs(page.request, "demo").catch(() => undefined);
    state = await (await page.request.get(api(`runs/${sent.runId}`))).json();
    if (state?.replied?.status === "done" || state?.status === "failed") break;
    await page.waitForTimeout(5000);
  }
  expect(state, JSON.stringify(state)).toMatchObject({ status: "done", replied: { status: "done" } });
  const thread = (await (await page.request.get(api(`messages/${sent.messageId}/thread`))).json()) as { replies: { author: Person; body: string }[]; channel: { name: string } };
  expect(thread.channel.name).toBe(`Automations · ${agent.name}`);
  expect(thread.replies.some((m) => m.author.id === agent.id && m.body.includes(marker))).toBe(true);
  await page.goto(sent.url);
  await expect(page.getByText(marker).last()).toBeVisible({ timeout: 30_000 });
});
