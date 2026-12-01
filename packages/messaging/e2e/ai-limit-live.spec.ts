import { test, expect } from "@playwright/test";
import { drainJobs, signIn } from "../../../tests/helpers";
import { ALLOWANCE_USED } from "../src/lib/failure";

/**
 * Checker 7 / core 14:42Z: when the workspace's daily AI allowance is used up, an agent's reply says so and when
 * it turns back on, never "Something went wrong". Runs only when the demo allowance is known to be used up
 * (ONE_AI_USED_UP=1). Spends no AI tokens (the gate refuses before any call). Deletes what it posts (T-1).
 */
test.skip(!process.env.ONE_AI_USED_UP || !process.env.ONE_DEMO_PASSWORD, "runs only with ONE_AI_USED_UP=1 and ONE_DEMO_PASSWORD");
test.setTimeout(240_000);

interface Run { status: string; error?: string | null }
interface Msg { id: string; agentRuns: Run[] }

test("used-up AI allowance: the agent says so and when it resets", async ({ page }) => {
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const api = (p: string) => `/api/w/demo/messaging/${p}`;
  const { members } = (await (await page.request.get(api("members"))).json()) as { members: { id: string; kind: string; name: string }[] };
  const agent = members.find((m) => m.kind === "agent")!;
  const { id: channelId } = (await (await page.request.post(api("dm"), { data: { with: [agent.id] } })).json()) as { id: string };
  const post = await page.request.post(api(`channels/${channelId}/messages`), { data: { body: `What are our opening hours? (limit check ${Date.now().toString(36)})` } });
  expect(post.status(), await post.text()).toBe(201);
  const trigger = ((await post.json()) as { message: Msg }).message;
  try {
    let run: Run | undefined;
    for (let i = 0; i < 20 && run?.status !== "failed" && run?.status !== "done"; i++) {
      await drainJobs(page.request, "demo").catch(() => undefined);
      const r = (await (await page.request.get(api(`channels/${channelId}?limit=50`))).json()) as { messages: Msg[] };
      run = r.messages.find((m) => m.id === trigger.id)?.agentRuns.at(-1);
      if (run?.status !== "failed" && run?.status !== "done") await page.waitForTimeout(3000);
    }
    console.log("AI_LIMIT_RUN " + JSON.stringify(run));
    expect(run?.status, "allowance is used up: the run fails before any AI call").toBe("failed");
    expect(run!.error).toBe(ALLOWANCE_USED);
    await page.goto(`/w/demo/messaging/c/${channelId}?m=${trigger.id}`);
    await expect(page.locator(`#m-${trigger.id}`)).toContainText("used today's AI allowance");
    await expect(page.locator(`#m-${trigger.id}`)).toContainText("00:00 UTC");
    await expect(page.locator(`#m-${trigger.id}`)).not.toContainText("Something went wrong");
    await page.screenshot({ path: `${process.env.ONE_PW_OUT ?? "/tmp"}/checker7_ai_limit.png` });
  } finally {
    await page.request.delete(api(`messages/${trigger.id}`)).catch(() => undefined);
  }
});

// Checker 8 MAJOR B2: "Catch up" on a demo workspace whose daily AI limit is used up must not show an upgrade offer.
test("used-up AI allowance: Catch up says so, no paid-plan upsell", async ({ page }) => {
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const side = (await (await page.request.get("/api/w/demo/messaging/sidebar")).json()) as { channels: { id: string; name: string }[] };
  const general = side.channels.find((c) => c.name === "general")!;
  await page.goto(`/w/demo/messaging/c/${general.id}`); // read-only: Catch up posts nothing
  await page.getByRole("button", { name: "Catch me up" }).click();
  const toast = page.getByText(/AI allowance is used up|coming to paid plans/).first();
  await expect(toast).toBeVisible();
  await page.screenshot({ path: `${process.env.ONE_PW_OUT ?? "/tmp"}/checker8_catchup_limit.png` });
  await expect(toast).toHaveText("Today's AI allowance is used up");
  await expect(page.getByText(/coming to paid plans|part of the paid plan/)).toHaveCount(0);
});
