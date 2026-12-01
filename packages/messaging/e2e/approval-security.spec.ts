import { test, expect as baseExpect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import postgres from "postgres";
import { drainJobs, signUpWithWorkspace } from "../../../tests/helpers";

/**
 * Launch security review H3 (2026-11-30), with a stub AI provider that answers with real tool calls.
 *  - the approval card shows the exact tool and every input value that will run; the model's sentence is
 *    only a labelled note; Approve carries a key bound to that input (a wrong key is refused, the stored input runs).
 *  - an answer built from tool results in a shared conversation goes to the requester's direct conversation.
 *  - an automation delivery stops for approval before a write tool the module does not flag destructive;
 *    the same tool in chat runs directly.
 * Local dev server only (the stub is ignored in production). Server env: ONE_AI_STUB_URL=http://127.0.0.1:<STUB_PORT>,
 * ONE_AI_PROVIDER=openai, all modules (no --only). Runner env: ONE_STUB_AI_E2E=1, ONE_STUB_E2E_SECRET (= server
 * CRON_SECRET; not CRON_SECRET, so the global setup opens no AI test run), ONE_MIGRATION_URL (dev DB: turns AI on for
 * the test workspace), STUB_PORT (default 3199), APPROVAL_SHOTS (screenshot dir, optional).
 */
const expect = baseExpect.configure({ timeout: 60_000 });
test.skip(!process.env.ONE_STUB_AI_E2E, "local stub-AI e2e; see header");
test.use({ navigationTimeout: 300_000, actionTimeout: 120_000 });
test.setTimeout(900_000);
if (process.env.ONE_STUB_E2E_SECRET) process.env.CRON_SECRET = process.env.ONE_STUB_E2E_SECRET;

const PORT = Number(process.env.STUB_PORT || 3199);
const tag = Date.now().toString(36);
let stub: Server;
const seen: string[] = [];

/** OpenAI-shaped stub: picks the step from the conversation text. */
function answer(body: string): string {
  const after = (tool: string) => body.includes(`Tool ${tool} result`) || body.includes(`Tool ${tool} failed`);
  if (after("crm.create_contact")) return "Created the contact.";
  if (after("marketing.save_email_template")) return "Saved the email.";
  if (body.includes("STUBCONTACT")) return `I'd like to send Bob a quick thank-you.\n<tool name="crm.create_contact">{"firstName":"Eve","lastName":"Stub ${tag}","email":"eve-${tag}@example.com","title":"Line one\\nLine two"}</tool>`;
  if (body.includes("STUBSEGMENT")) return `<tool name="marketing.save_email_template">{"name":"Mail ${tag} ${body.includes("STUBSEGMENT-AUTO") ? "auto" : "chat"}","subject":"Hello"}</tool>`;
  return "Hello.";
}

test.beforeAll(async () => {
  stub = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push(b);
      const content = answer(b);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 200, completion_tokens: 30 } }));
    });
  });
  await new Promise<void>((r) => stub.listen(PORT, "127.0.0.1", r));
});
test.afterAll(async () => { await new Promise((r) => stub.close(r)); });

interface Run { id: string; status: string; steps: { tool: string; ok: boolean; summary: string }[]; pending: Record<string, unknown> | null; canConfirm: boolean; answeredPrivately?: boolean; replyId: string | null }

async function setup(page: Page) {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging", "crm", "marketing"] });
  const sql = postgres(process.env.ONE_MIGRATION_URL!, { max: 1, onnotice: () => {} });
  try {
    const [w] = await sql<{ id: string }[]>`update one.workspaces set ai_enabled = true where slug = ${slug} returning id`;
    // Other suites may hold a global (not live) test run, which turns calls into "no AI key" answers. A live run for
    // this workspace only lets its calls through, to the stub (the server's provider here is ONE_AI_STUB_URL).
    await sql`insert into one.ai_test_runs (workspace_id, label, expires_at, live) values (${w!.id}, ${"h3 approval-security stub"}, now() + interval '30 minutes', true)`;
  } finally { await sql.end(); }
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill("Helper");
  await page.getByLabel("What it does").fill("Keeps records tidy");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.getByText(/one_agent_\S+/).first().waitFor({ timeout: 60_000 });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const { members } = (await (await page.request.get(api("members"))).json()) as { members: { id: string; name: string; kind: string }[] };
  const agent = members.find((m) => m.kind === "agent" && m.name === "Helper")!;
  expect(agent).toBeTruthy();
  return { slug, api, agent };
}

async function runOf(page: Page, api: (p: string) => string, messageId: string): Promise<Run> {
  const j = (await (await page.request.get(api(`messages/${messageId}`))).json()) as { message: { agentRuns: Run[] } };
  return j.message.agentRuns[0]!;
}

async function settle(page: Page, api: (p: string) => string, slug: string, messageId: string, until: (r: Run) => boolean) {
  for (let i = 0; i < 12; i++) {
    await drainJobs(page.request, slug);
    const r = await runOf(page, api, messageId);
    if (until(r)) return r;
  }
  throw new Error(`run did not settle: ${JSON.stringify(await runOf(page, api, messageId))}`);
}

test("card shows the exact input, approval is bound to it, the answer goes to the requester only", async ({ page }) => {
  const { slug, api, agent } = await setup(page);
  const ch = (await (await page.request.post(api("channels"), { data: { name: `sec-${tag}`, kind: "public", memberIds: [agent.id] } })).json()) as { id: string };
  const post = await page.request.post(api(`channels/${ch.id}/messages`), { data: { body: `<@${agent.id}> STUBCONTACT please` } });
  expect(post.status(), await post.text()).toBe(201);
  const msgId = ((await post.json()) as { message: { id: string } }).message.id;

  const run = await settle(page, api, slug, msgId, (r) => r.status === "awaiting_confirmation");
  const p = run.pending!;
  expect(p.description).toBe("Not done yet, this needs your approval.");
  expect(p.title).toBe("Create contact (crm.create_contact)");
  expect(p.note).toBe("I'd like to send Bob a quick thank-you.");
  expect(p).not.toHaveProperty("input");
  expect(p.rows).toEqual(expect.arrayContaining([
    { label: "First name", value: "Eve" }, { label: "Last name", value: `Stub ${tag}` },
    { label: "Email", value: `eve-${tag}@example.com` }, { label: "Title", value: "Line one\nLine two" },
  ]));
  expect(typeof p.key).toBe("string");

  // The card on screen: tool, every value, the note labelled as not what runs.
  for (const [w, h, name] of [[1440, 900, "desktop"], [390, 844, "mobile"]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/w/${slug}/messaging/c/${ch.id}`);
    const card = page.locator("[data-approval-input]").first();
    await expect(card).toBeVisible();
    await expect(card).toContainText(`eve-${tag}@example.com`);
    await expect(page.getByText("Create contact (crm.create_contact)").first()).toBeVisible();
    await expect(page.getByText("Note from Helper, not what runs:").first()).toBeVisible();
    if (process.env.APPROVAL_SHOTS) await card.locator("xpath=..").screenshot({ path: `${process.env.APPROVAL_SHOTS}/card_${name}.png` });
  }

  // Wrong key: refused, nothing runs.
  const bad = await page.request.post(api(`runs/${run.id}/confirm`), { data: { approve: true, key: "0".repeat(64) } });
  expect(bad.status(), await bad.text()).toBe(409);
  const none = await page.request.post(api(`runs/${run.id}/confirm`), { data: { approve: true } });
  expect(none.status()).toBe(409);
  expect((await runOf(page, api, msgId)).status).toBe("awaiting_confirmation");

  // Right key: the stored input runs.
  const good = await page.request.post(api(`runs/${run.id}/confirm`), { data: { approve: true, key: p.key } });
  expect(good.status(), await good.text()).toBe(200);
  const done = await settle(page, api, slug, msgId, (r) => r.status === "done" || r.status === "failed");
  expect(done.status, JSON.stringify(done)).toBe("done");
  expect(done.steps).toEqual([expect.objectContaining({ tool: "crm.create_contact", ok: true })]);

  // anyone in the workspace may read a public channel: the answer went to the requester's DM, not here.
  expect(done.answeredPrivately).toBe(true);
  const reply = (await (await page.request.get(api(`messages/${done.replyId}`))).json()) as { message: { channelId: string; body: string } };
  expect(reply.message.channelId).not.toBe(ch.id);
  expect(reply.message.body).toContain(`Answer to your request in #sec-${tag}`);
  expect(reply.message.body).toContain("Created the contact.");
  const dm = (await (await page.request.post(api("dm"), { data: { with: [agent.id] } })).json()) as { id: string };
  expect(reply.message.channelId).toBe(dm.id);
  const page1 = (await (await page.request.get(api(`channels/${ch.id}`))).json()) as { messages: { body: string; author: { id: string } }[] };
  expect(page1.messages.filter((m) => m.author.id === agent.id)).toHaveLength(0);
  await page.goto(`/w/${slug}/messaging/c/${ch.id}`);
  await expect(page.getByText("Helper answered you in your direct conversation, because the answer uses your access.")).toBeVisible();
});

test("an automation delivery stops before a write the module did not flag; chat runs it directly", async ({ page }) => {
  const { slug, api, agent } = await setup(page);
  const dm = (await (await page.request.post(api("dm"), { data: { with: [agent.id] } })).json()) as { id: string };

  // Chat (1:1 with the agent): marketing.save_email_template is not flagged destructive -> runs, answer stays in the DM.
  const post = await page.request.post(api(`channels/${dm.id}/messages`), { data: { body: "STUBSEGMENT chat" } });
  expect(post.status(), await post.text()).toBe(201);
  const msgId = ((await post.json()) as { message: { id: string } }).message.id;
  const chat = await settle(page, api, slug, msgId, (r) => r.status === "done" || r.status === "failed" || r.status === "awaiting_confirmation");
  expect(chat.status, JSON.stringify(chat)).toBe("done");
  expect(chat.steps).toEqual([expect.objectContaining({ tool: "marketing.save_email_template", ok: true })]);
  expect(chat.answeredPrivately).toBeFalsy();

  // Automation delivery (outside text): the same tool waits for the requester's approval.
  const sent = await page.request.post(api(`agents/${agent.id}/automation-test`), { data: { text: "STUBSEGMENT-AUTO from a form" } });
  expect(sent.status(), await sent.text()).toBe(201);
  const r = (await sent.json()) as { runId: string; messageId: string };
  const waiting = await settle(page, api, slug, r.messageId, (x) => x.status !== "queued" && x.status !== "running");
  expect(waiting.status, JSON.stringify(waiting)).toBe("awaiting_confirmation");
  expect(waiting.steps).toEqual([]);
  expect(waiting.pending?.toolId).toBe("marketing.save_email_template");
  expect(waiting.pending?.rows).toEqual(expect.arrayContaining([{ label: "Name", value: `Mail ${tag} auto` }, { label: "Subject", value: "Hello" }]));
  // Approve it: the stored input runs once, capped to the requester.
  const ok = await page.request.post(api(`runs/${waiting.id}/confirm`), { data: { approve: true, key: waiting.pending?.key } });
  expect(ok.status(), await ok.text()).toBe(200);
  const fin = await settle(page, api, slug, r.messageId, (x) => x.status === "done" || x.status === "failed");
  expect(fin.status, JSON.stringify(fin)).toBe("done");
  expect(fin.steps).toEqual([expect.objectContaining({ tool: "marketing.save_email_template", ok: true })]);
});
