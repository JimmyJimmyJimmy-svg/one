import { test, expect } from "@playwright/test";
import { drainJobs, signIn } from "../../../tests/helpers";

/**
 * Real AI agent reply, end to end, on a server whose AI gate is open for the demo workspace (staging).
 * Runs only with ONE_AI_LIVE=1. Env: ONE_E2E_URL, ONE_DEMO_PASSWORD, CRON_SECRET, VERCEL_BYPASS (staging SSO).
 * Spends a few hundred tokens of the capped demo budget per run.
 */
test.skip(!process.env.ONE_AI_LIVE, "live AI test runs only with ONE_AI_LIVE=1");
test.setTimeout(300_000);

interface Person { id: string; name: string; kind: "user" | "agent" }
interface Msg { id: string; body: string; author: Person; threadRootId: string | null; agentRuns: { status: string; error?: string | null }[] }

test("DM the demo agent and get a real reply", async ({ page }) => {
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const api = (p: string) => `/api/w/demo/messaging/${p}`;
  const { members } = (await (await page.request.get(api("members"))).json()) as { members: Person[] };
  const agent = members.find((m) => m.kind === "agent");
  expect(agent, "demo workspace has an agent").toBeTruthy();

  const dm = await page.request.post(api("dm"), { data: { with: [agent!.id] } });
  expect(dm.ok(), await dm.text()).toBeTruthy();
  const { id: channelId } = (await dm.json()) as { id: string };
  const marker = `check-${Date.now().toString(36)}`;
  const post = await page.request.post(api(`channels/${channelId}/messages`), {
    data: { body: `Reply with one short sentence that includes the word ${marker}.` },
  });
  expect(post.status(), await post.text()).toBe(201);
  const trigger = ((await post.json()) as { message: Msg }).message;

  // Wait for the agent's reply (drain jobs each round in case the queue is cron-driven).
  let reply: Msg | undefined;
  let lastRuns: Msg["agentRuns"] = [];
  for (let i = 0; i < 24 && !reply; i++) {
    await drainJobs(page.request, "demo").catch(() => undefined);
    // Newest page: the demo DM is reused across runs and grows (after=0 is the OLDEST page; failed past 50 messages).
    const r = (await (await page.request.get(api(`channels/${channelId}?limit=50`))).json()) as { messages: Msg[] };
    const t = r.messages.find((m) => m.id === trigger.id);
    lastRuns = t?.agentRuns ?? lastRuns;
    reply = r.messages.find((m) => m.author.id === agent!.id && m.body.includes(marker));
    if (!reply) await page.waitForTimeout(5000);
  }
  expect(reply, `agent replied (runs: ${JSON.stringify(lastRuns)})`).toBeTruthy();
  expect(lastRuns.some((r) => r.status === "done" && !r.error)).toBeTruthy();

  // And a person sees it in the chat UI.
  await page.goto(`/w/demo/messaging/c/${channelId}`);
  await expect(page.getByRole("log").getByText(marker).last()).toBeVisible({ timeout: 30_000 });
});
