/**
 * Contract 1.2.1 automation action "Message an agent" on Marketing sequences (owner item A), end to end through the
 * pages and endpoints people use (end-to-end rule):
 *  1. Free workspace (AI off): on the sequence screen pick an agent, write a message with a field, see the "needs AI"
 *     note, save. A person joins the list that starts the sequence -> the first email still goes out, and the
 *     sequence's "Messages sent" shows the filled message with "Skipped: AI features are coming to paid plans".
 *  2. Demo workspace (AI on): someone is added to a sequence -> the message lands in the agent's Automations thread
 *     -> the log shows Sent + Open thread, then the agent's reply (messaging.agent.replied, matched by correlationId).
 *     Opt-in (writes into demo, makes a live AI call): runs only with ONE_DEMO_PASSWORD and ONE_AI_LIVE=1.
 * Needs marketing + messaging on the server (devslot SERVER_CMD without --only, or staging). Env: CRON_SECRET,
 * ONE_DEMO_PASSWORD + ONE_AI_LIVE=1 (test 2).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signIn, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";
import { AGENT_DATA_NOTE } from "../src/domain/agent.ts";

test.describe.configure({ mode: "serial", timeout: 600_000 });
test.use({ actionTimeout: 60_000, navigationTimeout: 120_000 });
const T = { timeout: 60_000 };

async function call<T = any>(r: APIRequestContext, slug: string, method: string, p: string, data?: unknown): Promise<T> {
  const res = await r.fetch(`/api/w/${slug}/marketing/email/${p}`, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function drain(r: APIRequestContext, slug: string) {
  await r.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 }).catch(() => undefined);
}
/** Poll the sequence (draining this workspace's jobs) until its agent messages satisfy `want`. */
async function agentMessages(r: APIRequestContext, slug: string, sid: string, want: (m: any[]) => boolean, tries = 30) {
  let d: any = null;
  for (let i = 0; i < tries; i++) {
    await drain(r, slug);
    d = await call(r, slug, "GET", `sequences/${sid}`);
    if (want(d.agentMessages ?? [])) return d;
    await new Promise((res) => setTimeout(res, 2000));
  }
  return d;
}
async function sequenceWithEmail(r: APIRequestContext, slug: string, name: string, trigger: unknown) {
  const t = await call(r, slug, "POST", "templates", { name: `${name} email`, subject: `${name} hello`, blocks: [{ type: "text", body: `Thanks for joining. ${name}` }] });
  const seq = await call(r, slug, "POST", "sequences", { name, trigger, steps: [{ templateId: t.template.id, delayMinutes: 0 }] });
  return { sid: seq.sequence.id as string, templateId: t.template.id as string };
}
async function noSideScroll(p: Page) {
  expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), "page scrolls sideways").toBeLessThanOrEqual(0);
}

test("free workspace: set up on the sequence screen; a list join sends the email and logs 'Skipped: AI ... coming to paid plans'", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["marketing", "messaging"] });
  const r = page.request;
  const run = uid();
  // An agent on the AI team (the free plan may set agents up; they work once AI is on).
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill("Lead helper");
  await page.getByLabel("What it does").fill("Looks at new sign-ups");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("link", { name: /Lead helper/ })).toBeVisible(T);

  await call(r, slug, "PATCH", "settings", { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  const seg = await call(r, slug, "POST", "segments", { name: `Spring list ${run}`, kind: "static" });
  const { sid } = await sequenceWithEmail(r, slug, `Spring welcome ${run}`, { type: "segment_join", segmentId: seg.segment.id });
  await call(r, slug, "POST", `sequences/${sid}/activate`, {});

  const url = `/w/${slug}/marketing/email/sequences/${sid}`;
  await warmUp(r, [url]);
  await page.goto(url);
  await page.getByRole("button", { name: "Message an agent" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "Lead helper" });
  await page.getByLabel("Message to the agent").fill("New sign-up:");
  await page.getByLabel("Insert a field").selectOption("{{contact.name}}");
  await page.getByLabel("Insert a field").selectOption("{{trigger}}");
  await expect(page.getByLabel("Message to the agent")).toHaveValue("New sign-up: {{contact.name}} {{trigger}}");
  await expect(page.getByTestId("agent-ai-off")).toBeVisible();
  await page.getByRole("button", { name: "Save agent message" }).click();
  await expect(page.getByText("No messages yet.")).toBeVisible(T);
  const saved = await call(r, slug, "GET", `sequences/${sid}`);
  expect(saved.agentAction?.message).toBe("New sign-up: {{contact.name}} {{trigger}}");

  // Someone joins the list -> sequence starts -> email goes out; the agent step is skipped with the reason.
  const email = `lena-${run}@example.com`;
  const c = await call(r, slug, "POST", "contacts", { email, name: "Lena Park", consent: "express" });
  await call(r, slug, "POST", `segments/${seg.segment.id}/members`, { contactIds: [c.contact.id] });
  const d = await agentMessages(r, slug, sid, (ms) => ms.length === 1 && ms[0].status !== "pending");
  expect(d.agentMessages, JSON.stringify(d.agentMessages)).toHaveLength(1);
  const m = d.agentMessages[0];
  expect(m.status).toBe("ai_off");
  expect(m.text).toBe(`New sign-up: "Lena Park" Was added to the list "Spring list ${run}"\n\n${AGENT_DATA_NOTE}`); // quoted data
  expect(m.email).toBe(email);
  expect(d.enrollments.find((e: any) => e.email === email)).toBeTruthy();
  const mail = await outboxFor(r, email);
  expect(mail.filter((x) => x.subject === `Spring welcome ${run} hello`), "the sequence's email still goes out").toHaveLength(1);

  await page.reload();
  const line = page.getByTestId("agent-message").first();
  await expect(line).toContainText("Skipped: AI features are coming to paid plans", T); // @one/ui AI_COMING_TEXT, via messaging
  await expect(line).toContainText(m.text);
  await expect(line.getByRole("link", { name: email })).toBeVisible();
  // Phone: the panel and the log fit without sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByTestId("agent-action")).toBeVisible();
  await noSideScroll(page);

  // Remove: nothing is sent for the next person.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Remove agent message" }).click();
  await expect(page.getByRole("button", { name: "Message an agent" })).toBeVisible(T);
  const c2 = await call(r, slug, "POST", "contacts", { email: `max-${run}@example.com`, consent: "express" });
  await call(r, slug, "POST", `segments/${seg.segment.id}/members`, { contactIds: [c2.contact.id] });
  const after = await agentMessages(r, slug, sid, () => false, 2);
  expect(after.agentMessages).toHaveLength(1);
  expect(after.enrollments).toHaveLength(2);
});

test("demo workspace (AI on): added to a sequence -> agent thread -> log shows Sent, then the reply", async ({ page }) => {
  test.skip(!process.env.ONE_DEMO_PASSWORD || process.env.ONE_AI_LIVE !== "1", "opt-in: needs ONE_DEMO_PASSWORD and ONE_AI_LIVE=1 (writes into demo, live AI)");
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const r = page.request;
  const slug = "demo";
  const people = (await (await r.get(`/api/w/${slug}/messaging/members`)).json()) as { members: { id: string; name: string; kind: string }[] };
  const agent = people.members.find((m) => m.kind === "agent" && m.name !== "Automations");
  test.skip(!agent, "demo workspace has no AI agent");
  // Sequences need a business address to turn on; the shared demo may have none: set one for this run, removed after.
  const settings = await call(r, slug, "GET", "settings");
  const tempAddress = !settings.postalAddress;
  if (tempAddress) await call(r, slug, "PATCH", "settings", { postalAddress: "1 Test Street, Toronto ON M5V 1A1" });

  const run = uid();
  // Shared demo workspace: this run's own sequence and contact, deleted after.
  const { sid, templateId } = await sequenceWithEmail(r, slug, `E2E agent ${run}`, { type: "manual" });
  let contactId = "";
  try {
    await call(r, slug, "PUT", `sequences/${sid}/agent`, { agentId: agent!.id, message: "Reply with one short sentence welcoming {{contact.first_name}} ({{contact.email}})." });
    await call(r, slug, "POST", `sequences/${sid}/activate`, {});
    const email = `agent-${run}@example.com`;
    contactId = (await call(r, slug, "POST", "contacts", { email, name: "Rin Test", consent: "express" })).contact.id;
    await call(r, slug, "POST", `sequences/${sid}/enroll`, { contactIds: [contactId] });

    const sent = await agentMessages(r, slug, sid, (ms) => ms.length === 1 && ms[0].status !== "pending");
    const m = sent.agentMessages[0];
    expect(m?.status, JSON.stringify(sent.agentMessages)).toBe("sent");
    expect(m.text).toBe(`Reply with one short sentence welcoming "Rin" ("${email}").\n\n${AGENT_DATA_NOTE}`);
    expect(m.url).toMatch(new RegExp(`^/w/${slug}/messaging/c/`));
    const thread = await page.goto(m.url);
    expect(thread?.ok()).toBeTruthy();
    await expect(page.getByText(`welcoming Rin (${email})`).first()).toBeVisible(T);

    const replied = await agentMessages(r, slug, sid, (ms) => ms[0]?.replyStatus === "done" || ms[0]?.replyStatus === "failed", 40);
    expect(replied.agentMessages[0]?.replyStatus, JSON.stringify(replied.agentMessages)).toBe("done");
    await page.goto(`/w/${slug}/marketing/email/sequences/${sid}`);
    const line = page.getByTestId("agent-message").first();
    await expect(line).toContainText("Sent", T);
    await expect(line.getByRole("link", { name: "Open thread" })).toBeVisible();
    await expect(line.getByTestId("agent-reply")).toBeVisible();
  } finally {
    await r.fetch(`/api/w/${slug}/marketing/email/sequences/${sid}/pause`, { method: "POST" });
    await r.fetch(`/api/w/${slug}/marketing/email/sequences/${sid}`, { method: "DELETE" });
    await r.fetch(`/api/w/${slug}/marketing/email/templates/${templateId}`, { method: "DELETE" });
    if (contactId) await r.fetch(`/api/w/${slug}/marketing/email/contacts/${contactId}`, { method: "DELETE" });
    if (tempAddress) await r.fetch(`/api/w/${slug}/marketing/email/settings`, { method: "PATCH", data: { postalAddress: null }, headers: { "content-type": "application/json" } });
  }
});
