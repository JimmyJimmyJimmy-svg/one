import { test, expect, type Browser, type Page } from "@playwright/test";
import { signIn, signUpWithWorkspace, uid } from "../../../tests/helpers";

/**
 * Checker 7 (2026-11-28) fixes, one test per finding. Own workspaces only, except the read-only demo check at the end.
 *  - P2.5: the chat panel's list has the full page's sections (Starred, Channels, Direct messages), collapse, counts,
 *    "Show N more" for direct messages, and unread markers.
 *  - Phone: tapping a message never leaves the desktop hover toolbar on screen; tap targets >= 44 px.
 *  - "X is typing…" goes away as soon as X's message arrives.
 *  - Chat secondary text >= 4.5:1 (light and dark), measured on the composed colours (opacity included).
 *  - Rule-based Automations messages are not labelled AI.
 */
test.setTimeout(420_000);
const panel = (p: Page) => p.getByRole("region", { name: "Chat panel" });
const api = (slug: string, p: string) => `/api/w/${slug}/messaging/${p}`;
const bypass = process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {};

async function invite(page: Page, browser: Browser, slug: string, name: string) {
  await page.goto(`/w/${slug}/settings/members`);
  const email = `m-${uid()}@example.com`, password = `pw-${uid()}-ok`;
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send invite" }).click();
  const link = (await page.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(new URL(link).pathname);
  await p.getByRole("link", { name: "Create an account to join" }).click();
  await p.getByLabel("Your name").fill(name);
  await p.getByLabel("Password").fill(password);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("button", { name: "Accept and join" }).click();
  await p.waitForURL(`**/w/${slug}`);
  await p.goto(`/w/${slug}/messaging`); // joins the default channels
  return { ctx, page: p };
}

const channelIds = async (page: Page, slug: string) => {
  const v = (await (await page.request.get(api(slug, "sidebar"))).json()) as { channels: { id: string; name: string; kind: string }[] };
  return Object.fromEntries(v.channels.filter((c) => c.kind === "public").map((c) => [c.name, c.id]));
};

test("chat panel list has the full page's sections: Starred, counts, collapse, Show more, unread", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  await page.goto(`/w/${slug}/messaging`);
  const mates = [];
  for (const n of ["Ann", "Bob", "Cy", "Di"]) mates.push(await invite(page, browser, slug, `${n} Mate`));
  const { members } = (await (await page.request.get(api(slug, "members"))).json()) as { members: { id: string; name: string; kind: string }[] };
  const ids = members.filter((m) => / Mate$/.test(m.name)).map((m) => m.id);
  expect(ids).toHaveLength(4);
  // 4 one-to-one + 5 group conversations = 9 direct messages (one more than the 8 shown before "Show more").
  const groups = [[0], [1], [2], [3], [0, 1], [0, 2], [1, 2], [2, 3], [0, 1, 2]];
  for (const g of groups) expect((await page.request.post(api(slug, "dm"), { data: { with: g.map((i) => ids[i]) }, headers: bypass })).ok()).toBeTruthy();
  const ch = await channelIds(page, slug);
  // Star #random; Ann posts in #general (unread for the owner, no mention).
  expect((await page.request.post(api(slug, `channels/${ch.random}/prefs`), { data: { starred: true }, headers: bypass })).ok()).toBeTruthy();
  const post = await mates[0]!.page.request.post(api(slug, `channels/${ch.general}/messages`), { data: { body: `unread from Ann ${uid()}` }, headers: bypass });
  expect(post.status(), await post.text()).toBe(201);

  await page.goto(`/w/${slug}`);
  await page.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }).click();
  const p = panel(page);
  // Sections with counts, as on the full page.
  const starred = p.getByRole("button", { name: /^Starred\s*1/ });
  const channels = p.getByRole("button", { name: /^Channels\s*\d/ });
  const dms = p.getByRole("button", { name: /^Direct messages\s*9/ });
  await expect(starred).toBeVisible();
  await expect(channels).toBeVisible();
  await expect(dms).toBeVisible();
  // Starred holds #random; #general shows an unread marker.
  await expect(p.locator("#chat-section-starred").getByRole("button", { name: /random/ })).toBeVisible();
  const general = p.locator("#chat-section-channels").getByRole("button", { name: /general/ });
  await expect(general.getByRole("img", { name: "unread" })).toBeVisible();
  // Direct messages: 8 shown, the 9th behind "Show 1 more".
  const dmList = p.locator("#chat-section-dms");
  await expect(dmList.locator("button[data-chat-id]")).toHaveCount(8);
  await dmList.getByRole("button", { name: "Show 1 more" }).click();
  await expect(dmList.locator("button[data-chat-id]")).toHaveCount(9);
  await dmList.getByRole("button", { name: "Show fewer" }).click();
  await expect(dmList.locator("button[data-chat-id]")).toHaveCount(8);
  // Collapse and expand a section.
  await expect(channels).toHaveAttribute("aria-expanded", "true");
  await channels.click();
  await expect(channels).toHaveAttribute("aria-expanded", "false");
  await expect(p.locator("#chat-section-channels")).toHaveCount(0);
  await expect(channels).toContainText("1 new"); // unread count shown on a folded section
  await channels.click();
  await expect(general).toBeVisible();
  await page.screenshot({ path: `${process.env.ONE_PW_OUT ?? "/tmp"}/checker7_panel_sections.png` });
  for (const m of mates) await m.ctx.close();
});

test("typing indicator goes away as soon as the typist's message arrives", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  await page.goto(`/w/${slug}/messaging`);
  const ann = await invite(page, browser, slug, "Ann Typist");
  const ch = await channelIds(page, slug);
  await page.goto(`/w/${slug}/messaging/c/${ch.general}`);
  const typing = page.getByText("Ann Typist is typing…");
  // Signals are ephemeral: send a few until the owner's live connection has picked one up.
  for (let i = 0; i < 10 && !(await typing.isVisible()); i++) {
    await ann.page.request.post(api(slug, `channels/${ch.general}/typing`), { data: { rootId: null }, headers: bypass });
    await page.waitForTimeout(700);
  }
  await expect(typing).toBeVisible();
  const body = `typed and sent ${uid()}`;
  const r = await ann.page.request.post(api(slug, `channels/${ch.general}/messages`), { data: { body }, headers: bypass });
  expect(r.status()).toBe(201);
  await expect(page.getByText(body)).toBeVisible();
  // Before the fix the line stayed up to 6 s after the message (and longer after a reconnect replay).
  await expect(typing).toBeHidden({ timeout: 1500 });
  await ann.ctx.close();
});

test("phone: tapping a message leaves no hover toolbar; chat tap targets are at least 44 px @mobile", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const ch = await channelIds(page, slug);
  await page.goto(`/w/${slug}/messaging/c/${ch.general}`);
  const box = page.locator("section").getByRole("textbox").last();
  const text = `tap me ${uid()}`;
  await box.fill(text); await box.press("Enter");
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  const msg = page.locator('[id^="m-"]').filter({ hasText: text });
  await msg.getByText(text).tap();
  await expect(msg.locator("[data-hover-toolbar]")).toBeHidden();
  await msg.getByRole("button", { name: "Message actions" }).tap();
  await expect(page.getByRole("menu", { name: "Message actions" })).toBeVisible();
  await expect(msg.locator("[data-hover-toolbar]")).toBeHidden();
  await page.screenshot({ path: `${process.env.ONE_PW_OUT ?? "/tmp"}/checker7_phone_tap.png` });
  // Every visible button/link in the conversation is at least 44 px tall (wide enough too, except text links).
  const small = await page.locator("section").evaluate((root) => {
    const out: string[] = [];
    for (const el of Array.from(root.querySelectorAll("button, a, summary"))) {
      const r = (el as HTMLElement).getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      if (r.height < 44 || r.width < 44) out.push(`${(el.getAttribute("aria-label") ?? (el as HTMLElement).innerText).trim().slice(0, 30)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  });
  expect(small, small.join("; ")).toEqual([]);
});

test("touch tablet at desktop width: tap shows the action button's menu, never the hover toolbar", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const ch = await channelIds(page, slug);
  const ctx = await browser.newContext({ storageState: await page.context().storageState(), viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  await p.goto(`/w/${slug}/messaging/c/${ch.general}`);
  const box = p.locator("section").getByRole("textbox").last();
  const text = `tablet tap ${uid()}`;
  await box.fill(text); await box.press("Enter");
  await expect(p.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  const msg = p.locator('[id^="m-"]').filter({ hasText: text });
  await msg.getByText(text).tap();
  await expect(msg.locator("[data-hover-toolbar]")).toBeHidden();
  await msg.getByRole("button", { name: "Message actions" }).tap();
  const menu = p.getByRole("menu", { name: "Message actions" });
  await expect(menu).toBeVisible();
  await expect(msg.locator("[data-hover-toolbar]")).toBeHidden();
  // Staging 16 (slow link): the open menu closed when a late update re-laid out the list (the browser's pretend mouse
  // at the tap point "left" the message). Make the re-layout happen on purpose: another post arrives, list scrolls.
  const later = `arrives while the menu is open ${uid()}`;
  expect((await p.request.post(api(slug, `channels/${ch.general}/messages`), { data: { body: later }, headers: bypass })).status()).toBe(201);
  await expect(p.getByText(later)).toBeVisible();
  await p.waitForTimeout(300);
  await expect(menu).toBeVisible();
  // It still closes on a tap outside the message, and on Escape.
  await p.locator('[id^="m-"]').filter({ hasText: later }).getByText(later).tap();
  await expect(menu).toBeHidden();
  await msg.getByRole("button", { name: "Message actions" }).tap();
  await expect(menu).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await ctx.close();
});

/** Lowest contrast of visible text in `selector`, on composed colours: element opacity and translucent backgrounds count. */
async function lowestContrast(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const rgba = (s: string) => { const n = (s.match(/[\d.]+/g) ?? []).map(Number); return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 1]; };
    const over = (top: number[], under: number[]) => [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!));
    const bgOf = (el: Element | null): number[] => {
      const stack: number[][] = [];
      for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3]! > 0) { stack.push(c); if (c[3]! >= 1) break; } }
      let col = [255, 255, 255];
      for (const c of stack.reverse()) col = over(c, col);
      return col;
    };
    const opacityOf = (el: Element | null) => { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; };
    const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
    let min = 99, at = "";
    const root = document.querySelector(sel);
    if (!root) return { min: 0, at: `no ${sel}` };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement!;
      if (!n.textContent?.trim() || !el.offsetWidth || el.closest("[aria-hidden=true], .sr-only")) continue;
      const bg = bgOf(el), fg0 = rgba(getComputedStyle(el).color);
      const fg = over([fg0[0]!, fg0[1]!, fg0[2]!, fg0[3]! * opacityOf(el)], bg);
      const a = lum(fg), b = lum(bg), r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (r < min) { min = r; at = n.textContent.trim().slice(0, 40); }
    }
    // Placeholders: measured on the input's own colours.
    for (const i of Array.from(root.querySelectorAll("input[placeholder], textarea[placeholder]"))) {
      const c = rgba(getComputedStyle(i, "::placeholder").color), bg = bgOf(i), fg = over(c, bg);
      const a = lum(fg), b = lum(bg), r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (r < min) { min = r; at = `placeholder "${i.getAttribute("placeholder")}"`; }
    }
    return { min: Math.round(min * 100) / 100, at };
  }, selector);
}

for (const scheme of ["light", "dark"] as const) {
  test(`chat text meets 4.5:1 contrast (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
    const ch = await channelIds(page, slug);
    await page.request.post(api(slug, `channels/${ch.random}/prefs`), { data: { muted: true }, headers: bypass });
    await page.goto(`/w/${slug}/messaging/c/${ch.general}`);
    const box = page.locator("section").getByRole("textbox").last();
    for (const t of ["first line", "second line"]) { await box.fill(t); await box.press("Enter"); }
    await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
    await page.locator('[id^="m-"]').last().hover(); // compact-line time shows on hover
    const pageMin = await lowestContrast(page, "#one-main");
    await page.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }).click();
    await expect(panel(page).getByRole("button", { name: /general/ })).toBeVisible();
    const paneMin = await lowestContrast(page, '[aria-label="Chat panel"]');
    console.log("CHAT_CONTRAST " + JSON.stringify({ scheme, page: pageMin, pane: paneMin }));
    expect(pageMin.min, `chat page lowest at "${pageMin.at}"`).toBeGreaterThanOrEqual(4.5);
    expect(paneMin.min, `chat panel lowest at "${paneMin.at}"`).toBeGreaterThanOrEqual(4.5);
  });
}

// Read-only on the demo workspace (no posts): app-update cards come from the rule-based Automations principal.
test("Automations messages are marked as an app, not AI", async ({ page }) => {
  test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD (read-only demo check)");
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const side = (await (await page.request.get(api("demo", "sidebar"))).json()) as { channels: { id: string; name: string }[] };
  let found: { id: string; channelId: string } | null = null;
  for (const c of side.channels.filter((x) => ["sales", "general", "finance"].includes(x.name))) {
    const r = (await (await page.request.get(api("demo", `channels/${c.id}?limit=50`))).json()) as { messages: { id: string; channelId: string; author: { name: string; kind: string; system?: boolean } }[] };
    const m = r.messages.find((x) => x.author.name === "Automations");
    if (m) {
      expect(m.author.system, "Automations author carries system").toBe(true);
      found = { id: m.id, channelId: c.id };
      break;
    }
  }
  test.skip(!found, "no Automations message in the demo's #sales/#general/#finance");
  await page.goto(`/w/demo/messaging/c/${found!.channelId}?m=${found!.id}`);
  const row = page.locator(`#m-${found!.id}`);
  await expect(row.getByText("App", { exact: true })).toBeVisible();
  await expect(row.getByText("AI", { exact: true })).toHaveCount(0);
});
