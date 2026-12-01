/**
 * Design-review screenshot capture, not a test of behaviour. Runs only with ONE_CAPTURE_DIR set:
 *   ONE_CAPTURE_DIR=/abs/dir npx playwright test packages/marketing/e2e/design --project=desktop --workers=1
 * Signs up a fresh workspace, fills it with demo-shaped data via the api, then captures every marketing screen at
 * 1440x900, 768x1024 and 390x844: viewport shot (above the fold) + full page, plus the mobile menu open.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { signUpWithWorkspace, warmUp } from "../../../../tests/helpers";

const DIR = process.env.ONE_CAPTURE_DIR;
test.skip(!DIR, "capture only");
test.setTimeout(900_000);

const day = (o: number) => new Date(Date.now() + o * 86_400_000).toISOString().slice(0, 10);
async function call(r: APIRequestContext, slug: string, method: string, p: string, data?: unknown): Promise<any> {
  const res = await r.fetch(`/api/w/${slug}/marketing/${p}`, { method, data, headers: { "content-type": "application/json" }, timeout: 120_000 });
  const body = await res.json().catch(() => ({}));
  if (!res.ok()) console.log(`seed ${method} ${p}: ${res.status()} ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}
const rel = (a: string) => { const u = new URL(a, "http://x"); return u.pathname + u.search; };

async function seed(r: APIRequestContext, slug: string) {
  const site = await call(r, slug, "POST", "sites", { name: "Northwind Studio" });
  const { page } = await call(r, slug, "POST", "pages", {
    siteId: site.site?.id, title: "Spring consultation", path: "/spring", kind: "landing", metaDescription: "A free 20-minute design consultation.",
    blocks: [
      { type: "hero", heading: "Plan your new kitchen with a designer", subheading: "Book a free 20-minute consultation this month.", ctaLabel: "Book a consultation", ctaHref: "#form" },
      { type: "text", heading: "What happens on the call", body: "We look at your space, your budget and your timeline, then sketch two options you can take away." },
      { type: "form", formId: site.formId, heading: "Book a consultation" },
    ],
  });
  const pub = page ? await call(r, slug, "POST", `pages/${page.id}/publish`) : {};
  const goal = await call(r, slug, "POST", "plan/goals", { title: "More booked consultations", goal: "Turn website visitors into booked consultations this quarter.", periodStart: day(-14), periodEnd: day(76) });
  const gid = goal.id ?? goal.goal?.id;
  const camp = await call(r, slug, "POST", "campaigns", { name: "Spring consultation offer", strategyId: gid, startsAt: new Date(Date.now() - 7 * 86_400_000).toISOString(), endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), channels: ["email", "web", "social"], status: "active" });
  const cid = camp.id ?? camp.campaign?.id;
  await call(r, slug, "POST", "plan/hypotheses", { strategyId: gid, statement: "A shorter form on the offer page gets more people to book.", metricKey: "form_conversion_rate", scopeType: "campaign", scopeIds: [cid], baseline: 3, target: 5 });
  const people = [["Ada Lovelace", "ada"], ["Grace Hopper", "grace"], ["Alan Turing", "alan"], ["Katherine Johnson", "katherine"], ["Linus Park", "linus"], ["Maya Chen", "maya"]];
  for (const [name, e] of people) await call(r, slug, "POST", "email/contacts", { name, email: `${e}@example.com`, consent: "express", tags: ["demo"] });
  const t1 = await call(r, slug, "POST", "email/templates", { name: "Welcome", subject: "Thanks for getting in touch", preheader: "Here is what happens next.", blocks: [
    { type: "heading", text: "Thanks for getting in touch" }, { type: "text", body: "We will reply within one working day. Meanwhile, here are a few recent projects." }, { type: "button", label: "See our work", href: "https://example.com/work" }] });
  const t2 = await call(r, slug, "POST", "email/templates", { name: "Follow-up: book a call", subject: "Want to talk it through?", preheader: "A free 20-minute consultation.", blocks: [
    { type: "heading", text: "A free 20-minute call" }, { type: "text", body: "If you are still weighing options, a short call usually answers most questions." }, { type: "button", label: "Book a time", href: "https://example.com/book" }] });
  const tid1 = t1.template?.id ?? t1.id, tid2 = t2.template?.id ?? t2.id;
  const b = await call(r, slug, "POST", "email/broadcasts", { name: "Spring offer announcement", templateId: tid1, campaignId: cid });
  const s = await call(r, slug, "POST", "email/sequences", { name: "New enquiry follow-up", trigger: { type: "form", formId: site.formId }, campaignId: cid, steps: [{ delayMinutes: 0, templateId: tid1 }, { delayMinutes: 4320, templateId: tid2 }] });
  for (const [title, channel, o] of [["Announce the spring offer", "email", 2], ["Before/after post", "social", 4], ["Refresh the offer page", "web", 6]] as const)
    await call(r, slug, "POST", "calendar", { title, channel, campaignId: cid, date: day(o), time: "10:00" });
  // Home page with a menu (landing pages have none by design): nav link to the offer page, home published.
  let homeUrl: string | null = null;
  if (site.site?.id) {
    await call(r, slug, "PATCH", `sites/${site.site.id}`, { nav: [{ label: "Spring offer", href: "/spring" }, { label: "Home", href: "/" }] });
    const full = await call(r, slug, "GET", `sites/${site.site.id}`);
    const home = (full.pages ?? full.site?.pages ?? []).find((p: any) => p.path === "/");
    if (home) {
      // The starter home page holds instructions ("Say in one sentence...") that cannot be published; fill it like an owner would.
      await call(r, slug, "PATCH", `pages/${home.id}`, { blocks: [
        { type: "hero", heading: "Kitchens designed around how you cook", subheading: "Northwind Studio plans and fits made-to-measure kitchens across the city, from first sketch to final tile.", ctaLabel: "Get in touch", ctaHref: "#form" },
        { type: "features", heading: "Why choose us", items: [
          { title: "One designer, start to finish", body: "The person who measures your room is the person who signs off the fitting." },
          { title: "Clear, fixed quotes", body: "You get an itemised price before work starts, and it does not creep." },
          { title: "Local workshop", body: "Cabinets are built in our own workshop, so lead times stay short." },
        ] },
        { type: "text", heading: "About us", body: "We are a small studio of designers and joiners. Since 2014 we have planned more than 400 kitchens, most of them for families who wanted more space without moving house." },
        { type: "form", formId: site.formId, heading: "Get in touch" },
      ] });
      const hp = await call(r, slug, "POST", `pages/${home.id}/publish`);
      homeUrl = hp.page?.url ? rel(hp.page.url) : null;
    }
  }
  return { homeUrl, cid, tid1, bid: b.broadcast?.id ?? b.id, sid: s.sequence?.id ?? s.id, pageId: page?.id, siteId: site.site?.id, publicUrl: pub.page?.url ? rel(pub.page.url) : null };
}

// 1180 = compact main (main < 960 px) with a wide window, as with the chat pane open (W6 U14 M1/M2).
const VIEWPORTS = [{ n: "1440", w: 1440, h: 900 }, { n: "1180", w: 1180, h: 900 }, { n: "0768", w: 768, h: 1024 }, { n: "0390", w: 390, h: 844 }];

async function shoot(page: Page, name: string, path: string, notes: string[]) {
  for (const v of VIEWPORTS) {
    await page.setViewportSize({ width: v.w, height: v.h });
    const res = await page.goto(path, { waitUntil: "networkidle", timeout: 120_000 }).catch((e) => (notes.push(`${name}@${v.n}: ${e}`), null));
    if (!res) continue;
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => {
      // Document AND #one-main (main is its own scroller inside an overflow-hidden shell: U14 K11).
      const main = document.getElementById("one-main"); const d = document.documentElement;
      const sw = Math.max(d.scrollWidth - d.clientWidth, main ? main.scrollWidth - main.clientWidth : 0);
      return { sw: sw + d.clientWidth, cw: d.clientWidth, mainW: main?.clientWidth ?? null, h1: [...document.querySelectorAll("h1")].map((h) => h.textContent?.trim()).slice(0, 2) }; });
    notes.push(`${name}@${v.n}: status ${res.status()} url ${new URL(page.url()).pathname} hscroll ${m.sw > m.cw + 1 ? `YES ${m.sw}>${m.cw}` : "no"} main ${m.mainW} h1 ${JSON.stringify(m.h1)}`);
    if (v.w === 390) {
      // Measured tap targets (not eyeballed): visible controls whose clickable box is under 44 px in either dimension.
      // A checkbox/radio counts with its wrapping label; links inside running text are exempt.
      const small = await page.evaluate(() => {
        const out: string[] = [];
        const els = document.querySelectorAll<HTMLElement>("main button, main a[href], main select, main input[type=checkbox], main input[type=radio], main [role=button], main label.menu-toggle, header button, body > div button");
        for (const el of els) {
          const st = getComputedStyle(el);
          if (st.visibility === "hidden" || st.display === "none" || el.closest("[aria-hidden=true]") || el.closest(".hp")) continue;
          if (el.tagName === "A" && el.closest("p, li") && !el.className.includes("btn")) continue;
          let box = el.getBoundingClientRect();
          if (box.width === 0 || box.height === 0) continue;
          const t = (el as HTMLInputElement).type;
          if (el.tagName === "INPUT" && (t === "checkbox" || t === "radio")) { const l = el.closest("label") ?? (el.id ? document.querySelector(`label[for="${el.id}"]`) : null); if (l) box = l.getBoundingClientRect(); }
          if (box.width < 44 || box.height < 44) out.push(`${el.tagName.toLowerCase()}[${(el.getAttribute("aria-label") || el.textContent || (el as HTMLInputElement).name || "").trim().slice(0, 24)}] ${Math.round(box.width)}x${Math.round(box.height)}`);
        }
        return out;
      });
      notes.push(`${name}@${v.n} small_targets ${small.length}${small.length ? ": " + small.slice(0, 8).join("; ") : ""}`);
    }
    await page.screenshot({ path: `${DIR}/${name}__${v.n}_fold.png` });
    await page.screenshot({ path: `${DIR}/${name}__${v.n}_full.png`, fullPage: true });
  }
}

test("capture marketing screens", async ({ page }) => {
  mkdirSync(DIR!, { recursive: true });
  const { slug } = await signUpWithWorkspace(page, { name: "Dana Demo" });
  const ids = await seed(page.request, slug);
  const base = `/w/${slug}/marketing`;
  const paths: [string, string][] = [
    ["01_overview", base], ["02_plan", `${base}/plan`], ["03_campaigns", `${base}/campaigns`],
    ["04_campaign", `${base}/campaigns/${ids.cid}`], ["05_calendar", `${base}/calendar`],
    ["06_email", `${base}/email`], ["07_templates", `${base}/email/templates`], ["08_template", `${base}/email/templates/${ids.tid1}`],
    ["09_broadcast", `${base}/email/broadcasts/${ids.bid}`], ["10_sequences", `${base}/email/sequences`], ["11_sequence", `${base}/email/sequences/${ids.sid}`],
    ["12_audience", `${base}/email/audience`], ["13_sites", `${base}/sites`],
    ["15_segments", `${base}/email/audience/segments`],
    ["17_email_not_found", `${base}/email/broadcasts/00000000-0000-4000-8000-000000000000`], ["18_not_found", `${base}/no-such-page`],
    ["19_site_not_found", `${base}/sites/00000000-0000-4000-8000-000000000000`],
    ...(ids.siteId && ids.pageId ? [["16_page_editor", `${base}/sites/${ids.siteId}/pages/${ids.pageId}`] as [string, string]] : []),
  ];
  await warmUp(page.request, paths.map((p) => p[1]));
  const notes: string[] = [`slug ${slug}`, `ids ${JSON.stringify(ids)}`];
  for (const [n, p] of paths) await shoot(page, n, p, notes);
  // Editors reached by clicking (paths are internal to the sites area).
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/sites`);
  const links = await page.locator(`a[href*="/marketing/sites/"]`).evaluateAll((as) => [...new Set(as.map((a) => (a as HTMLAnchorElement).getAttribute("href")!))]);
  notes.push(`sites links ${JSON.stringify(links.slice(0, 12))}`);
  for (const [i, l] of links.slice(0, 4).entries()) await shoot(page, `14_site_${i}`, l, notes);
  if (ids.publicUrl) await shoot(page, "20_public_page", ids.publicUrl, notes);
  if (ids.homeUrl) await shoot(page, "21_public_home", ids.homeUrl, notes); else notes.push("21_public_home: no home page url");
  // Contact detail (U14 M6), reached from the audience list.
  await page.goto(`${base}/email/audience`, { waitUntil: "networkidle" });
  const contact = await page.locator(`a[href*="/audience/contacts/"]`).first().getAttribute("href").catch(() => null);
  if (contact) await shoot(page, "17_contact", contact, notes); else notes.push("17_contact: no contact link");
  // Calendar items in view (U14 M3): week view of the week holding the first item.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/calendar`, { waitUntil: "networkidle" });
  const chip = page.locator("main button[draggable]:visible").first();
  if (await chip.count()) { await chip.scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: `${DIR}/18_calendar_items__1440_fold.png` }); }
  else notes.push("18_calendar_items: no item chip");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/calendar`, { waitUntil: "networkidle" });
  const chip390 = page.locator("main button[draggable]:visible").first();
  if (await chip390.count()) { await chip390.scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: `${DIR}/18_calendar_items__0390_fold.png` }); }
  // Dialogs with selects/option lists (U14 M4).
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/campaigns`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "New campaign" }).first().click().catch((e) => notes.push(`40_campaign_new: ${e}`));
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${DIR}/40_campaign_new_dialog__1440_fold.png` });
  await page.goto(`${base}/plan`, { waitUntil: "networkidle" });
  const goalLink = page.locator(`a[href*="/marketing/plan/"]`).first();
  if (await goalLink.count()) {
    await page.goto(await goalLink.getAttribute("href") as string, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Add a test" }).first().click().catch((e) => notes.push(`41_add_test: ${e}`));
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${DIR}/41_add_test_dialog__1440_fold.png` });
  } else notes.push("41_add_test: no goal link");
  // Mobile menu open on the app shell and on the hosted page.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [n, p] of [["30_menu_app", base], ["31_menu_public", ids.homeUrl]] as const) {
    if (!p) continue;
    await page.goto(p, { waitUntil: "networkidle" });
    const btn = page.getByRole("button", { name: /menu|navigation/i }).or(page.locator("label.menu-toggle")).first();
    if (await btn.count()) { await btn.click(); await page.waitForTimeout(400); notes.push(`${n}: menu button found`); } else notes.push(`${n}: NO menu button`);
    await page.screenshot({ path: `${DIR}/${n}__0390_fold.png` });
  }
  writeFileSync(`${DIR}/notes.txt`, notes.join("\n") + "\n");
  expect(notes.length).toBeGreaterThan(2);
});
