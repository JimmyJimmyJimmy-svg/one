/**
 * Design review capture (not a regression test): runs only with CRM_SCREENS=<out dir>.
 * Seeds the demo CRM + a few inbound replies, then captures key pages at 1440 / 768 / 390 at three scroll positions
 * (top, +1 viewport, bottom) of the app's inner scroll container, and logs overflow of every inner scroller.
 */
import { test, type Page } from "@playwright/test";
import { drainJobs, signUpWithWorkspace, simulate, warmUp } from "../../../tests/helpers";

const OUT = process.env.CRM_SCREENS;
test.skip(!OUT, "set CRM_SCREENS to capture");
test.describe.configure({ mode: "serial", timeout: 1_800_000 });
test.use({ navigationTimeout: 150_000, actionTimeout: 60_000 });

/** The element that actually scrolls the page body (the shell scrolls an inner container, not the document). */
const scroller = (p: Page) => p.evaluate(() => {
  const s = document.getElementById("one-main") ?? (document.scrollingElement as HTMLElement);
  s.setAttribute("data-shot-scroller", "1");
  const inner = Array.from(document.querySelectorAll<HTMLElement>("*")).filter((e) => e.scrollWidth > e.clientWidth + 1 && /(auto|scroll|hidden)/.test(getComputedStyle(e).overflowX) && e.clientWidth > 50)
    .map((e) => `${e.tagName.toLowerCase()}.${String(e.className).split(" ").slice(0, 2).join(".")}:+${e.scrollWidth - e.clientWidth}`);
  return { height: s.scrollHeight, view: s.clientHeight, innerOverflow: inner.slice(0, 5) };
});

test("capture", async ({ browser }) => {
  const page = await browser.newPage();
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  const crm = (p = "") => `/w/${slug}/crm${p ? `/${p}` : ""}`;
  const seeded = await page.request.post(`/api/w/${slug}/crm/demo/seed`);
  console.log("seed", seeded.status(), (await seeded.text()).slice(0, 200));
  const contacts = (await (await page.request.get(`/api/w/${slug}/crm/contacts`)).json()) as { id: string; email: string | null }[];
  const withEmail = contacts.filter((c) => c.email).slice(0, 3);
  const texts = ["Thanks, can we move the call to Thursday afternoon?", "Sounds good. Please send the proposal with the annual pricing.", "Not the right time for us, check back in Q2."];
  for (const [i, c] of withEmail.entries()) await simulate(page.request, { kind: "inbound", workspace: slug, channel: "email", module: "crm", from: c.email!, subject: "Re: Following up", text: texts[i]! });
  await drainJobs(page.request, slug);
  await page.goto(crm());
  const deal = await page.locator(`a[href*="/crm/deals/"]:not([href*="/deals/new"])`).first().getAttribute("href");
  await page.goto(crm("contacts"));
  const contact = await page.locator(`a[href*="/crm/contacts/"]:not([href*="/contacts/new"])`).first().getAttribute("href");
  await page.goto(crm("inbox"));
  const thread = await page.locator(`a[href*="/crm/inbox/"]`).first().getAttribute("href").catch(() => null);
  console.log("targets", { deal, contact, thread });
  const pages: [string, string][] = [
    ["board", crm()], ["deal", deal!], ["contacts", crm("contacts")], ["contact", contact!], ["inbox", crm("inbox")],
    ...(thread ? [["thread", thread] as [string, string]] : []),
    ["tasks", crm("tasks")], ["sequences", crm("sequences")], ["automations", crm("automations")], ["reports", crm("reports")], ["deal-new", crm("deals/new")],
  ];
  const only = process.env.CRM_SCREENS_PAGES?.split(",").filter(Boolean); // spot re-capture, e.g. "board,thread"
  if (only?.length) pages.splice(0, pages.length, ...pages.filter(([n]) => only.includes(n)));
  await warmUp(page.request, pages.map((p) => p[1]));
  const state = await page.context().storageState();
  for (const [vw, vh, tag] of [[1440, 900, "d"], [768, 1024, "t"], [390, 844, "m"]] as const) {
    const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, storageState: state });
    const p = await ctx.newPage();
    for (const [name, url] of pages) {
      await p.goto(url);
      await p.waitForLoadState("networkidle").catch(() => {});
      const docOverflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const s = await scroller(p);
      console.log(`${tag} ${name} docOverflowX=${docOverflow} scrollH=${s.height} view=${s.view} innerOverflowX=${JSON.stringify(s.innerOverflow)}`);
      const positions = [0, s.view, s.height];
      for (const [i, y] of positions.entries()) {
        if (i > 0 && s.height <= s.view + 4) break; // nothing below the fold
        await p.evaluate((top) => { const el = document.querySelector<HTMLElement>("[data-shot-scroller]")!; el.scrollTo(0, top); window.scrollTo(0, top); }, y);
        await p.waitForTimeout(150);
        await p.screenshot({ path: `${OUT}/${tag}_${name}_${["fold", "mid", "bottom"][i]}.png` });
      }
    }
    await ctx.close();
  }
  await page.close();
});
