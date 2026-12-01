import { test, expect as baseExpect, type Page } from "@playwright/test";
import { signUpWithWorkspace, warmUp } from "../../../tests/helpers";
import { stagingLatency } from "./latency";

/**
 * W2 checker 5 (staging, B1): five messages sent ~0.25 s apart all looked sent at once; the tab was closed 3 s later.
 * Posts went out one at a time (2-7 s each on staging), so only 2 had left the page; the other 3 were gone, with no
 * leave-page prompt, nothing kept, nothing resent and no "Not sent". Required: every Enter gives exactly one
 * message, in order, or one that stays visible as not sent; while sending, the message says so.
 * Here every message POST is answered 2.5 s late (the request itself reaches the server at once), like staging.
 * Note: Playwright forwards intercepted posts itself, so test 1 shows the posts leave the page before it closes; that
 * the browser finishes a keepalive request after close is the browser's guarantee, not tested here. Test 2 covers
 * posts that never got out (kept in storage, sent when the chat opens again).
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

test.beforeAll(async ({ request }) => {
  test.setTimeout(600_000);
  const w = "/w/warm";
  await warmUp(request, ["/signup", "/onboarding", w, `${w}/messaging`, `${w}/messaging/c/00000000-0000-4000-8000-000000000000`, "/api/w/warm/messaging/sidebar"]);
});

const POST_RE = /\/messaging\/channels\/[0-9a-f-]{36}\/messages$/;
const isPost = (url: string, method: string) => method === "POST" && POST_RE.test(new URL(url).pathname);

/** Message posts answered late: forwarded at once, the answer held `ms`. */
async function slowAnswers(page: Page, ms: number) {
  await page.route((u) => POST_RE.test(u.pathname), async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const res = await route.fetch().catch(() => null);
    if (!res) return route.abort().catch(() => undefined);
    const body = await res.body().catch(() => null);
    await new Promise((r) => setTimeout(r, ms));
    await route.fulfill({ status: res.status(), headers: res.headers(), body: body ?? "" }).catch(() => undefined);
  });
}

async function openGeneral(page: Page, name: string) {
  const { slug } = await signUpWithWorkspace(page, { name });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  const href = await nav.getByRole("link", { name: "general", exact: true }).getAttribute("href");
  const id = href!.match(/\/c\/([0-9a-f-]{36})/)![1]!;
  await page.goto(`/w/${slug}/messaging/c/${id}`);
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  return { slug, id, url: `/w/${slug}/messaging/c/${id}` };
}

async function bodies(p: Page, slug: string, id: string) {
  const r = await p.request.get(`/api/w/${slug}/messaging/channels/${id}?after=0&limit=100`);
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { messages: { body: string }[] }).messages.map((m) => m.body);
}

async function sendFive(page: Page, tag: string) {
  const box = page.locator("textarea").first();
  await box.click();
  const sent: string[] = [];
  for (let i = 0; i < 5; i++) {
    const msg = `${tag}-${i}`;
    await page.keyboard.type(msg);
    await page.keyboard.press("Enter");
    sent.push(msg);
    await page.waitForTimeout(250);
  }
  return sent;
}

/** Every message on the server exactly once, in the order sent. */
async function expectDelivered(p: Page, slug: string, id: string, sent: string[], tag: string) {
  await expect.poll(async () => (await bodies(p, slug, id)).filter((b) => b.startsWith(tag)).length, { timeout: 40_000 }).toBe(sent.length);
  await p.waitForTimeout(3000); // late duplicates would show up here
  expect((await bodies(p, slug, id)).filter((b) => b.startsWith(tag))).toEqual(sent);
}

test("closing the tab while messages are still sending loses none", async ({ page, context }) => {
  await stagingLatency(page);
  const { slug, id } = await openGeneral(page, "Cleo Close");
  await slowAnswers(page, 2500); // registered after stagingLatency, so it handles the posts
  const left: string[] = [];
  page.on("request", (r) => { if (isPost(r.url(), r.method())) left.push((JSON.parse(r.postData() ?? "{}") as { body: string }).body); });
  const sent = await sendFive(page, "close");
  // Shown at once, and visibly not finished yet.
  for (const m of sent) await expect(page.getByRole("log").getByText(m, { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(page.locator('[data-pending="sending"]').first()).toContainText("Sending");
  await page.screenshot({ path: "/tmp/om-pw/w2close_sending.png" });
  await page.waitForTimeout(1500);
  console.log(`requests that left the page before close: ${left.length} of ${sent.length}`);
  await page.close();
  const check = await context.newPage();
  await expectDelivered(check, slug, id, sent, "close-");
});

test("messages a closed tab could not send go out when the chat is opened again", async ({ page, context }) => {
  // Posts from this tab never reach the server (as if the connection dropped while the tab closed). Done inside the
  // page: a Playwright route cannot hold the keepalive request the page sends as it closes (measured 2026-11-28 on
  // staging: route-held posts all arrived at close; review/w3_closetab), so it would not test this path.
  await page.addInitScript((src) => {
    const re = new RegExp(src);
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      return (init?.method ?? "GET").toUpperCase() === "POST" && re.test(u.pathname) ? new Promise<Response>(() => undefined) : real(input, init);
    };
  }, POST_RE.source);
  const { slug, id, url } = await openGeneral(page, "Remy Reopen");
  const sent = await sendFive(page, "reopen");
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(5);
  // Leaving while sending asks first.
  const asked = new Promise<boolean>((resolve) => {
    page.once("dialog", async (d) => { resolve(d.type() === "beforeunload"); await d.accept().catch(() => undefined); });
    setTimeout(() => resolve(false), 10_000);
  });
  await page.close({ runBeforeUnload: true });
  expect(await asked).toBe(true);
  await page.waitForEvent("close").catch(() => undefined);
  expect((await bodies(await context.newPage(), slug, id)).filter((b) => b.startsWith("reopen-"))).toEqual([]);
  const again = await context.newPage();
  await again.goto(url);
  await expectDelivered(again, slug, id, sent, "reopen-");
  await expect(again.locator("[data-pending]")).toHaveCount(0, { timeout: 40_000 });
  for (const m of sent) await expect(again.getByRole("log").getByText(m, { exact: true })).toHaveCount(1);
});

test("held posts when the tab closes: each message arrives once, in order, at close or when the chat opens again", async ({ page, context }) => {
  // The staging shape: posts held by the network when the tab closes. Some or all may go out with the page-close
  // request; the rest are sent when the chat opens again. Either way: once each, in order, none left as sending.
  const { slug, id, url } = await openGeneral(page, "Hana Held");
  await page.route((u) => POST_RE.test(u.pathname), (route) => (route.request().method() === "POST" ? undefined : route.fallback()));
  const sent = await sendFive(page, "held");
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(5);
  page.once("dialog", (d) => d.accept().catch(() => undefined));
  await page.close({ runBeforeUnload: true });
  await page.waitForEvent("close").catch(() => undefined);
  const check = await context.newPage();
  await check.waitForTimeout(3000);
  console.log(`held: arrived at close ${(await bodies(check, slug, id)).filter((b) => b.startsWith("held-")).length} of 5`);
  const again = await context.newPage();
  await again.goto(url);
  await expectDelivered(again, slug, id, sent, "held-");
  await expect(again.locator("[data-pending]")).toHaveCount(0, { timeout: 40_000 });
  for (const m of sent) await expect(again.getByRole("log").getByText(m, { exact: true })).toHaveCount(1);
});

test("a duplicated tab does not take an open tab's messages; it sends them once that tab closes", async ({ page, context }) => {
  const { slug, id, url } = await openGeneral(page, "Dana Dup");
  await page.route((u) => POST_RE.test(u.pathname), (route) => (route.request().method() === "POST" ? undefined : route.fallback()));
  const sent = await sendFive(page, "dup");
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(5);
  // A duplicated tab starts with a copy of this tab's sessionStorage (same tab id).
  const tabId = await page.evaluate(() => sessionStorage.getItem("one-chat-tab"));
  expect(tabId).toBeTruthy();
  const dup = await context.newPage();
  await dup.addInitScript((t) => { if (!sessionStorage.getItem("one-chat-tab")) sessionStorage.setItem("one-chat-tab", t); }, tabId!);
  await dup.goto(url);
  await expect(dup.locator('section[aria-busy="true"]')).toHaveCount(0);
  await dup.waitForTimeout(3000);
  await expect(dup.locator("[data-pending]")).toHaveCount(0);
  expect(await dup.evaluate(() => sessionStorage.getItem("one-chat-tab"))).not.toBe(tabId);
  expect((await bodies(dup, slug, id)).filter((b) => b.startsWith("dup-"))).toEqual([]);
  // The first tab closes without getting them out: the open duplicate picks them up and sends them.
  await page.close();
  await expectDelivered(dup, slug, id, sent, "dup-");
  await expect(dup.locator("[data-pending]")).toHaveCount(0, { timeout: 40_000 });
});

test("real network: closing right after sending loses none", async ({ page, context }) => {
  const { slug, id } = await openGeneral(page, "Nell Net");
  const sent = await sendFive(page, "net");
  await page.waitForTimeout(200);
  await page.close();
  await expectDelivered(await context.newPage(), slug, id, sent, "net-");
});
