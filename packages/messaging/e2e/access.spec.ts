import { test, expect as baseExpect, type Browser, type APIRequestContext } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

/**
 * Access rules through the API (the agent-callable surface): a private channel, its messages, files and search
 * results are invisible to a teammate who is not in it, and become visible when they are added.
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

const run = uid();
const B = { name: "Pat Peer", email: `pat-${run}@example.com`, password: `pw-${run}-pat` };

async function teammate(browser: Browser, ownerReq: APIRequestContext, slug: string) {
  const page = await (await browser.newContext()).newPage();
  // invite via the owner's session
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
  return page;
}

test("private channel, files and search follow membership", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Ola Owner", apps: ["messaging"] });
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const pat = await teammate(browser, page.request, slug);
  const mres = await page.request.get(api("members"));
  expect(mres.status(), await mres.text()).toBe(200);
  const members = (await mres.json()) as { members: { id: string; name: string }[] };
  const patId = members.members.find((m) => m.name === B.name)!.id;

  const created = await page.request.post(api("channels"), { data: { name: `secret-${run}`, kind: "private" } });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const post = await page.request.post(api(`channels/${id}/messages`), { data: { body: `zebrafish plan ${run}` } });
  expect(post.status()).toBe(201);
  const up = await page.request.post(api(`channels/${id}/files`), { multipart: { file: { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("secret") } } });
  expect(up.status()).toBe(201);
  const att = (await up.json()) as { id: string; url: string };
  expect((await page.request.post(api(`channels/${id}/messages`), { data: { body: "file", attachmentIds: [att.id] } })).status()).toBe(201);
  expect((await page.request.get(att.url)).status()).toBe(200);

  // Pat is not in it: 404 everywhere, no search hits, no file
  for (const p of [`channels/${id}`, `channels/${id}/details`]) expect((await pat.request.get(api(p))).status()).toBe(404);
  expect((await pat.request.post(api(`channels/${id}/messages`), { data: { body: "hi" } })).status()).toBe(404);
  expect((await pat.request.post(api(`channels/${id}/join`), { data: {} })).status()).toBe(404);
  expect((await pat.request.get(att.url)).status()).toBe(404);
  const s1 = (await (await pat.request.get(api(`search?q=zebrafish`))).json()) as { results: unknown[] };
  expect(s1.results.length).toBe(0);
  const side = (await (await pat.request.get(api("sidebar"))).json()) as { channels: { id: string }[] };
  expect(side.channels.some((c) => c.id === id)).toBe(false);

  // Added: everything opens, including the older file
  expect((await page.request.post(api(`channels/${id}/members`), { data: { ids: [patId] } })).status()).toBe(200);
  expect((await pat.request.get(api(`channels/${id}`))).status()).toBe(200);
  expect((await pat.request.get(att.url)).status()).toBe(200);
  const s2 = (await (await pat.request.get(api(`search?q=zebrafish`))).json()) as { results: unknown[] };
  expect(s2.results.length).toBe(1);

  // Removed again: closed again
  expect((await page.request.delete(api(`channels/${id}/members/${patId}`))).status()).toBe(200);
  expect((await pat.request.get(att.url)).status()).toBe(404);
  expect((await pat.request.get(api(`channels/${id}`))).status()).toBe(404);

  // Other workspace's ids are not found; empty/oversized input rejected
  expect((await pat.request.get(api(`channels/00000000-0000-4000-8000-000000000000`))).status()).toBe(404);
  expect((await page.request.post(api(`channels/${id}/messages`), { data: { body: "x".repeat(9000) } })).status()).toBe(400);
  expect((await page.request.post(api(`messages/${(await post.json()).message.id}/reactions`), { data: { emoji: "<b>" } })).status()).toBe(400);
});
