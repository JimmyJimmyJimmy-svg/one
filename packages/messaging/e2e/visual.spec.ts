import { test, expect } from "@playwright/test";
import { uid, recordWorkspace, signIn } from "../../../tests/helpers";
import type { Page, Browser } from "@playwright/test";

/**
 * Screenshots for the design review (not a pass/fail flow test). Runs only with ONE_VISUAL=1.
 * Output: ONE_VISUAL_DIR (default /tmp/one-messaging-shots). Viewports: desktop 1440x900, tablet 768x1024, phone 390x844.
 */
test.skip(!process.env.ONE_VISUAL, "visual capture runs only with ONE_VISUAL=1");
test.setTimeout(600_000);
const DIR = process.env.ONE_VISUAL_DIR || "/tmp/one-messaging-shots";

// Dev-only overlay (Next.js dev indicator) is not part of the product; hide it so it doesn't cover controls.
const HIDE_DEV = "nextjs-portal{display:none!important}";

async function signUp(page: Page, name: string, email: string, password: string) {
  await page.goto("/signup");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
}

async function teammate(page: Page, browser: Browser, slug: string, run: string) {
  const email = `sam-${run}@example.com`, password = `pw-${run}-sam`;
  await page.goto(`/w/${slug}/settings/members`);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send invite" }).click();
  const status = page.getByRole("status").filter({ hasText: "Invite sent" });
  const link = (await status.textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(new URL(link).pathname);
  await p.getByRole("link", { name: "Create an account to join" }).click();
  await p.getByLabel("Your name").fill("Sam Rivera");
  await p.getByLabel("Password").fill(password);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.getByRole("button", { name: "Accept and join" }).click();
  await p.waitForURL(`**/w/${slug}`);
  await p.goto(`/w/${slug}/messaging`);
  await p.getByRole("navigation", { name: "Conversations" }).getByRole("link", { name: "general" }).waitFor();
  return { ctx, p };
}

test("capture chat screens for design review", async ({ page, browser }) => {
  const run = uid();
  const slug = `northwind-${run.slice(-4)}`;
  await signUp(page, "Olivia Chen", `olivia.chen+${run.slice(-4)}@example.com`, `pw-${run}-olivia`);
  await page.waitForURL("**/onboarding");
  await page.getByLabel("Business name").fill("Northwind Studio");
  await page.getByLabel("Address").fill(slug);
  recordWorkspace(slug);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL(`**/w/${slug}`);
  const sam = await teammate(page, browser, slug, run);
  const api = (p: string) => `/api/w/${slug}/messaging/${p}`;
  const side = (await (await page.request.get(api("sidebar"))).json()) as { channels: { id: string; slug: string | null }[] };
  const general = side.channels.find((c) => c.slug === "general")!;
  const lines: [Page, string][] = [
    [page, "Morning all. Q4 numbers are in the shared drive."],
    [sam.p, "Thanks! I'll go through the **pipeline** section before standup."],
    [page, "Reminder: client demo moves to Thursday 2pm."],
    [sam.p, "Can someone check the invoice for Acme? It shows as overdue but they paid last week."],
    [page, "On it. Looks like the payment landed on the wrong account, fixing now."],
    [page, "Here is the plan for launch week:\n- Monday: final copy\n- Tuesday: QA\n- Wednesday: go live"],
  ];
  let rootId = "";
  for (const [who, body] of lines) {
    const r = await who.request.post(api(`channels/${general.id}/messages`), { data: { body } });
    expect(r.status()).toBe(201);
    const j = (await r.json()) as { message: { id: string } };
    if (body.startsWith("Can someone")) rootId = j.message.id;
  }
  for (const [who, body] of [[page, "Found it, thanks for flagging."], [sam.p, "Marked as paid. Sending them a note."]] as [Page, string][]) {
    await who.request.post(api(`channels/${general.id}/messages`), { data: { body, threadRootId: rootId } });
  }
  await page.request.post(api(`messages/${rootId}/reactions`), { data: { emoji: "👍" } });
  const lp = (await (await page.request.post(api("channels"), { data: { name: "launch-plan", kind: "public", topic: "Everything for launch week" } })).json()) as { id?: string; channel?: { id: string } };
  const lpId = lp.channel?.id ?? lp.id;
  // List states for the panel/sidebar review: a starred channel, an unread one (Sam), a muted one, and a DM.
  if (lpId) {
    await sam.p.request.post(api(`channels/${lpId}/join`));
    await sam.p.request.post(api(`channels/${lpId}/messages`), { data: { body: "Launch checklist is up, please review." } });
  }
  const random = side.channels.find((c) => c.slug === "random");
  if (random) {
    await page.request.post(api(`channels/${random.id}/prefs`), { data: { starred: true } });
  }
  const samId = ((await (await page.request.get(api("members"))).json()) as { members: { id: string; name: string }[] }).members.find((m) => m.name === "Sam Rivera")?.id;
  if (samId) {
    const dm = (await (await page.request.post(api("dm"), { data: { with: [samId] } })).json()) as { id: string };
    await sam.p.request.post(api(`channels/${dm.id}/messages`), { data: { body: "Quick one: can you send me the deck?" } });
  }

  const views: [string, number, number][] = [["desktop", 1440, 900], ["tablet", 768, 1024], ["phone", 390, 844]];
  for (const [name, width, height] of views) {
    const ctx = await browser.newContext({ viewport: { width, height }, storageState: await page.context().storageState(), isMobile: name === "phone", hasTouch: name !== "desktop" });
    const p = await ctx.newPage();
    await p.addInitScript((css) => { addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st); }); }, HIDE_DEV);
    // 1. conversation list / landing
    await p.goto(`/w/${slug}/messaging`);
    await p.getByRole("navigation", { name: "Conversations" }).getByRole("link", { name: "general" }).waitFor();
    await p.screenshot({ path: `${DIR}/${name}-1-home.png` });
    // 2. channel view
    await p.goto(`/w/${slug}/messaging/c/${general.id}`);
    await p.getByRole("log").getByText("launch week").waitFor();
    await p.waitForTimeout(800);
    await p.screenshot({ path: `${DIR}/${name}-2-channel.png` });
    // 3. thread open
    await p.getByRole("button", { name: /2 replies/ }).first().click();
    await p.getByRole("complementary", { name: "Thread" }).getByText("Marked as paid").waitFor();
    await p.screenshot({ path: `${DIR}/${name}-3-thread.png` });
    // 4. search results
    await p.goto(`/w/${slug}/messaging/search?q=invoice`);
    await p.waitForLoadState("networkidle").catch(() => {});
    await p.screenshot({ path: `${DIR}/${name}-4-search.png` });
    // 5. new channel form
    await p.goto(`/w/${slug}/messaging/new`);
    await p.getByLabel("Name").waitFor();
    await p.getByRole("option", { name: /Sam Rivera/ }).waitFor();
    await p.screenshot({ path: `${DIR}/${name}-5-new-channel.png` });
    // 6-7. chat panel over another page: list, then a conversation
    await p.goto(`/w/${slug}/settings`);
    const opener = name === "desktop" ? p.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }) : p.getByRole("banner").getByRole("button", { name: "Open Chat" });
    await opener.click();
    const pane = p.getByRole("region", { name: "Chat panel" });
    if (await pane.getByRole("button", { name: "All conversations" }).isVisible()) await pane.getByRole("button", { name: "All conversations" }).click();
    await pane.getByRole("button", { name: /general/ }).first().waitFor();
    await p.waitForTimeout(500);
    await p.screenshot({ path: `${DIR}/${name}-6-panel-list.png` });
    await pane.getByRole("button", { name: /general/ }).first().click();
    await pane.getByText("launch week").waitFor();
    await p.waitForTimeout(500);
    await p.screenshot({ path: `${DIR}/${name}-7-panel-chat.png` });
    await pane.getByRole("button", { name: "Close chat" }).click();
    // phone: tap a message (no hover toolbar may stay), then the app menu (mobile nav affordance)
    if (name === "phone") {
      await p.goto(`/w/${slug}/messaging/c/${general.id}`);
      await p.getByRole("log").getByText("Reminder: client demo").tap();
      await p.waitForTimeout(400);
      await p.screenshot({ path: `${DIR}/${name}-8-tap-message.png` });
    }
    // phone: the app menu open (mobile nav affordance)
    if (name === "phone") {
      await p.goto(`/w/${slug}/messaging`);
      await p.getByRole("button", { name: "Open menu" }).click();
      await p.waitForTimeout(500);
      await p.screenshot({ path: `${DIR}/${name}-9-menu.png` });
    }
    await ctx.close();
  }
  await sam.ctx.close();
});

// Read-only demo screens (no posts): agents in the list and in conversations, rule-based Automations cards.
test("capture demo agent and automation screens", async ({ browser }) => {
  test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD");
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as [string, number, number][]) {
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: name === "phone", hasTouch: name === "phone" });
    const p = await ctx.newPage();
    await p.addInitScript((css) => { addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st); }); }, HIDE_DEV);
    await signIn(p, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
    const side = (await (await p.request.get("/api/w/demo/messaging/sidebar")).json()) as { channels: { id: string; name: string }[] };
    const sales = side.channels.find((c) => c.name === "sales");
    if (sales) {
      await p.goto(`/w/demo/messaging/c/${sales.id}`);
      await p.getByRole("log").waitFor();
      await p.waitForTimeout(1000);
      await p.screenshot({ path: `${DIR}/demo-${name}-sales.png` });
    }
    await p.goto("/w/demo/settings");
    const opener = name === "desktop" ? p.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }) : p.getByRole("banner").getByRole("button", { name: "Open Chat" });
    await opener.click();
    const pane = p.getByRole("region", { name: "Chat panel" });
    if (await pane.getByRole("button", { name: "All conversations" }).isVisible()) await pane.getByRole("button", { name: "All conversations" }).click();
    await pane.getByRole("button", { name: /^Channels/ }).waitFor();
    await pane.locator("div.overflow-y-auto").first().evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await p.waitForTimeout(500);
    await p.screenshot({ path: `${DIR}/demo-${name}-panel-agents.png` });
    await ctx.close();
  }
});
