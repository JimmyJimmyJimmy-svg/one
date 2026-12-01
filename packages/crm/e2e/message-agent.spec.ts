/**
 * Contract 1.2.1 automation action "Message an agent", end to end (end-to-end rule: the same endpoints and pages people use).
 *  1. Free workspace (AI off): builder shows the step with the "needs AI" note; at run the step logs
 *     "Skipped" (AI is off) and the automation's other step still runs. Screens for the design pass (CRM_SCREENS=1).
 *  2. Demo workspace (AI on): a new deal fires the automation -> the agent's Automations thread exists -> the run log
 *     shows the sent message, then the agent's reply (messaging.agent.replied matched by correlationId).
 *     Without ONE_AI_LIVE the reply may be "<agent> couldn't finish" (no model key); with ONE_AI_LIVE it must be "<agent> replied".
 * Test 2 runs only with CRM_DEMO_LIVE=1 (it leaves a soft-deleted deal and an agent thread in demo).
 * Needs crm + messaging on the server (devslot: SERVER_CMD without --only). Env: CRON_SECRET, ONE_DEMO_PASSWORD.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { drainJobs, signIn, signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 600_000 });
test.use({ actionTimeout: 60_000, navigationTimeout: 120_000 });
const T = { timeout: 30_000 };
const SHOTS = process.env.CRM_SCREENS_DIR ?? "test-results/crm-message-agent";

async function call<T = any>(r: APIRequestContext, slug: string, method: string, p: string, data?: unknown): Promise<T> {
  const res = await r.fetch(`/api/w/${slug}/crm/${p}`, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function agentMessages(r: APIRequestContext, slug: string, automationId: string, want: (m: any) => boolean, tries = 30) {
  let msgs: any[] = [];
  for (let i = 0; i < tries; i++) {
    await drainJobs(r, slug).catch(() => undefined);
    const a = await call(r, slug, "GET", `automations/${automationId}`);
    msgs = a.runs.flatMap((x: any) => x.agent_messages ?? []);
    if (msgs.length && msgs.every(want)) return { msgs, runs: a.runs };
    await new Promise((res) => setTimeout(res, 2000));
  }
  return { msgs, runs: [] as any[] };
}
/** Desktop 1440 + mobile 390: top of the page, the middle, and the bottom of the app's inner scroller (#one-main). */
async function shoot(page: Page, name: string) {
  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(300);
    for (const [pos, f] of [["top", 0], ["mid", 0.5], ["bottom", 1]] as const) {
      await page.evaluate((frac) => { const s = document.getElementById("one-main") ?? (document.scrollingElement as HTMLElement); s.scrollTop = (s.scrollHeight - s.clientHeight) * frac; }, f);
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${SHOTS}/${name}-${w}-${pos}.png` });
    }
    const overflow = await page.evaluate(() => { const s = document.getElementById("one-main") ?? document.documentElement; return s.scrollWidth - s.clientWidth; });
    expect(overflow, `${name} at ${w}: horizontal overflow`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test("free workspace: step visible with the AI note; at run 'Skipped: AI is off', other steps run", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "messaging"] });
  const r = page.request;
  // An agent on the AI team (free plan may set agents up; they start working once AI is on).
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill("Deal helper");
  await page.getByLabel("What it does").fill("Looks at new deals");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("link", { name: /Deal helper/ })).toBeVisible(T);

  // Builder: choose the action, the agent, a message with a merge field.
  await page.goto(`/w/${slug}/crm/automations/new`);
  await page.getByLabel("Name", { exact: true }).fill("New deal triage");
  await page.getByLabel("Trigger", { exact: true }).selectOption("crm.deal.created");
  await page.getByLabel("Action", { exact: true }).selectOption("message_agent");
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "Deal helper" });
  await page.getByLabel("Message to the agent").fill("New deal: ");
  await page.getByLabel("Insert a field").selectOption("{{deal.title}}");
  await expect(page.getByLabel("Message to the agent")).toHaveValue("New deal: {{deal.title}}");
  await expect(page.getByTestId("agent-step-ai-off")).toBeVisible();
  // One platform wording (core @one/ui AiNote): no plan names, a working "Ask to be notified" link.
  await expect(page.getByTestId("agent-step-ai-off")).toContainText("Messaging an agent is an AI feature, coming to paid plans.");
  await expect(page.getByTestId("agent-step-ai-off").getByRole("link", { name: "Ask to be notified" })).toHaveAttribute("href", `/w/${slug}/settings/ai`);
  await expect(page.getByText(/part of the paid plan|Pro plan/)).toHaveCount(0);
  await page.getByRole("button", { name: "Add action" }).click();
  await page.getByLabel("Task", { exact: true }).last().fill("Call the contact");
  if (process.env.CRM_SCREENS) await shoot(page, "builder-free");
  await page.getByRole("button", { name: "Save automation" }).click();
  await page.waitForURL(/\/crm\/automations\/[0-9a-f-]{36}$/);
  const automationId = page.url().split("/").pop()!;

  const pipelines = await call<any[]>(r, slug, "GET", "pipelines");
  const title = `Triage ${uid()}`;
  await call(r, slug, "POST", "deals", { title, pipelineId: pipelines[0].id, stageId: pipelines[0].stages[0].id });
  const { msgs, runs } = await agentMessages(r, slug, automationId, (m) => m.status !== "pending");
  expect(msgs.length, JSON.stringify(runs)).toBe(1);
  expect(msgs[0].status).toBe("ai_off");
  expect(msgs[0].text).toBe(`New deal: ${title}`);
  expect(runs[0].status).toBe("succeeded");
  expect(runs[0].detail.actions).toEqual(["message_agent", "create_task"]);
  const tasks = await call<any[]>(r, slug, "GET", "tasks?mine=0");
  expect(tasks.some((t) => t.subject === "Call the contact" && t.deal_title === title), JSON.stringify(tasks.map((t) => t.subject))).toBeTruthy();

  await page.reload();
  const line = page.getByTestId("agent-message").first();
  await expect(line).toContainText("Skipped", T);
  await expect(line).toContainText("Messaging an agent is an AI feature, coming to paid plans."); // shared wording (checker 9 MAJOR 5)
  await expect(line).not.toContainText("allowance");
  await expect(line).toContainText(`New deal: ${title}`);
  if (process.env.CRM_SCREENS) await shoot(page, "runlog-free");
});

test("demo workspace (AI on): deal -> agent thread -> run log shows message + reply", async ({ page }) => {
  // Writes into the shared demo workspace (a deal, an automation, an agent thread), so opt-in only: core asked for
  // zero demo-side residue (checker 7 wall 2026-11-28). Test 1 covers the flow in a throwaway workspace.
  test.skip(!process.env.CRM_DEMO_LIVE, "demo-workspace run is opt-in: set CRM_DEMO_LIVE=1");
  test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD");
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const r = page.request;
  const slug = "demo";
  const people = (await (await r.get(`/api/w/${slug}/messaging/members`)).json()) as { members: { id: string; name: string; kind: string }[] };
  const agent = people.members.find((m) => m.kind === "agent");
  test.skip(!agent, "demo workspace has no AI agent");

  const pipelines = await call<any[]>(r, slug, "GET", "pipelines");
  const marker = uid();
  // Shared demo workspace: the automation only fires for deals carrying this run's marker, and is deleted after.
  const a = await call(r, slug, "POST", "automations", {
    name: `E2E agent step ${marker}`, enabled: true, trigger: { event: "crm.deal.created" },
    conditions: [{ field: "deal.title", op: "contains", value: marker }],
    actions: [{ type: "message_agent", agentId: agent!.id, message: `Reply with one short sentence about the deal {{deal.title}}.` }],
  });
  let dealId = "";
  try {
    dealId = (await call(r, slug, "POST", "deals", { title: `Agent check ${marker}`, pipelineId: pipelines[0].id, stageId: pipelines[0].stages[0].id })).id;
    const sent = await agentMessages(r, slug, a.id, (m) => m.status !== "pending");
    expect(sent.msgs.length, JSON.stringify(sent.runs)).toBe(1);
    const m = sent.msgs[0];
    expect(m.status, m.status_message).toBe("sent");
    expect(m.url).toMatch(new RegExp(`^/w/${slug}/messaging/c/`));
    // The agent's Automations thread exists and carries the message.
    const thread = await page.goto(m.url);
    expect(thread?.ok()).toBeTruthy();
    await expect(page.getByText(`about the deal Agent check ${marker}`).first()).toBeVisible(T);

    const live = !!process.env.ONE_AI_LIVE;
    const replied = await agentMessages(r, slug, a.id, (x) => x.reply_status === "done" || x.reply_status === "failed", live ? 40 : 20);
    // Messaging reports every finished run (no model key on a local server = "failed"): a reply line must appear.
    expect(replied.msgs[0]?.reply_status, JSON.stringify(replied.msgs)).toMatch(live ? /^done$/ : /^(done|failed)$/);
    await page.goto(`/w/${slug}/crm/automations/${a.id}`);
    const line = page.getByTestId("agent-message").first();
    await expect(line).toContainText("Sent", T);
    // Design review blocker: AI is on here (the message was sent), so the builder must not say it is off.
    await expect(page.getByTestId("agent-step-ai-off")).toHaveCount(0);
    await expect(line.getByRole("link", { name: "Open thread" })).toBeVisible();
    await expect(line.getByTestId("agent-reply")).toBeVisible();
    if (process.env.CRM_SCREENS) await shoot(page, "runlog-demo");
  } finally {
    await r.fetch(`/api/w/${slug}/crm/automations/${a.id}`, { method: "DELETE" });
    if (dealId) await r.fetch(`/api/w/${slug}/crm/deals/${dealId}`, { method: "DELETE" });
  }
});
