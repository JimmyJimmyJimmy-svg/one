import { test, expect as baseExpect, type Browser, type APIRequestContext } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

/**
 * Contract 1.3.0 (W4), end to end with two real people:
 *  - Home "Needs your attention" lists a mention and a DM waiting for the owner's reply, each with one "Reply" action
 *    that opens the message; replying removes it.
 *  - Business health (admin API) counts Chat's "questions to teammates" from the public channel only: the DM never
 *    shows up there (DMs and private channels are not health data).
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

const run = uid();
const B = { name: "Pat Peer", email: `pat-${run}@example.com`, password: `pw-${run}-pat` };

async function teammate(browser: Browser, ownerReq: APIRequestContext, slug: string) {
  const page = await (await browser.newContext()).newPage();
  const owner = await (await browser.newContext({ storageState: await ownerReq.storageState() })).newPage();
  await owner.goto(`/w/${slug}/settings/members`);
  await owner.getByLabel("Email").fill(B.email);
  await owner.getByRole("button", { name: "Send invite" }).click();
  const link = (await owner.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  await page.goto(new URL(link).pathname);
  await page.getByRole("link", { name: "Create an account to join" }).click();
  await page.getByLabel("Your name").fill(B.name);
  await page.getByLabel("Password").fill(B.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("button", { name: "Accept and join" }).click();
  await page.waitForURL(`**/w/${slug}`, { timeout: 120_000 });
  await owner.context().close();
  return page;
}

test("Home lists mentions and DMs waiting for my reply; Reply opens them; health counts public questions only", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Olga Owner", apps: ["messaging"] });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const pat = await teammate(browser, page.request, slug);

  const members = (await (await page.request.get(api("members"))).json()) as { members: { id: string; name: string }[] };
  const ownerId = members.members.find((m) => m.name === "Olga Owner")!.id;
  const sidebar = (await (await pat.request.get(api("sidebar"))).json()) as { channels: { id: string; slug: string | null }[] };
  const general = sidebar.channels.find((c) => c.slug === "general")!.id;

  // Pat: a mention in #general and a DM, both to Olga.
  const ask = await pat.request.post(api(`channels/${general}/messages`), { data: { body: `<@${ownerId}> can you check the Acme quote?` } });
  expect(ask.status(), await ask.text()).toBe(201);
  const askId = ((await ask.json()) as { message: { id: string } }).message.id;
  const dm = (await (await pat.request.post(api("dm"), { data: { with: [ownerId] } })).json()) as { id: string };
  const dmPost = await pat.request.post(api(`channels/${dm.id}/messages`), { data: { body: "Private: are we still on for 3pm?" } });
  expect(dmPost.status(), await dmPost.text()).toBe(201);
  // W4-2 M3: a later "Okay" neither replaces the quote nor asks for a reply; quote and wait name the 3pm ask.
  const ack = await pat.request.post(api(`channels/${dm.id}/messages`), { data: { body: "Okay" } });
  expect(ack.status(), await ack.text()).toBe(201);

  // Olga's Home.
  await page.goto(`/w/${slug}`);
  const box = page.getByTestId("home-attention");
  await expect(box.getByText("Pat Peer mentioned you in #general")).toBeVisible();
  await expect(box.getByText("Reply to Pat Peer")).toBeVisible();
  await expect(box.getByText("“can you check the Acme quote?”", { exact: false })).toBeVisible();
  const dmRow = box.locator("li").filter({ hasText: "Reply to Pat Peer" });
  await expect(dmRow.getByText("“Private: are we still on for 3pm?”", { exact: false })).toBeVisible();
  await expect(dmRow.getByText("“Okay”", { exact: false })).toHaveCount(0);
  await expect(dmRow.getByText("2 messages", { exact: false })).toHaveCount(0);
  const row = box.locator("li").filter({ hasText: "mentioned you in #general" });
  await expect(row.getByRole("link", { name: "Reply" })).toHaveCount(1);
  await row.getByRole("link", { name: "Reply" }).click();
  await page.waitForURL(new RegExp(`/w/${slug}/messaging/c/${general}`));
  await expect(page.getByText("can you check the Acme quote?")).toBeVisible();

  // She answers the DM; Home drops it and keeps the mention.
  const reply = await page.request.post(api(`channels/${dm.id}/messages`), { data: { body: "Yes, 3pm works." } });
  expect(reply.status()).toBe(201);
  await page.goto(`/w/${slug}`);
  await expect(box.getByText("Pat Peer mentioned you in #general")).toBeVisible();
  await expect(box.getByText("Reply to Pat Peer")).toHaveCount(0);

  // A thread reply answers the mention.
  const tr = await page.request.post(api(`channels/${general}/messages`), { data: { body: "Checked, it's right.", threadRootId: askId } });
  expect(tr.status()).toBe(201);
  await page.goto(`/w/${slug}`);
  await expect(page.getByText("Pat Peer mentioned you in #general")).toHaveCount(0);

  // Business health (Olga is admin): Chat's question type is there; the DM is not anywhere in it.
  const h = await page.request.get(`/api/core/health/${slug}?fresh=1`);
  expect(h.status(), await h.text()).toBe(200);
  const body = await h.text();
  const json = JSON.parse(body) as { byRecordType: { recordType: string; output: number }[] };
  const q = json.byRecordType.find((t) => t.recordType === "messaging.question");
  expect(q, body).toBeTruthy();
  expect(q!.output, body).toBeGreaterThan(0);
  expect(body).not.toContain("3pm");
  expect(body).not.toContain(dm.id);

  // Pat is not an admin: no health.
  expect((await pat.request.get(`/api/core/health/${slug}`)).status()).toBe(403);
});
