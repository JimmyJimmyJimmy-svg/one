/**
 * Website area of @one/marketing, end to end against a real server + dev DB.
 *   F2  build + publish a landing page with a form (UI + api); the public URL renders, noindex by default.
 *   F3  a visitor sends the form from the hosted page (real browser submit + a replay in the exact urlencoded shape the
 *       page posts); the result is verified through the api: submission, contact + consent, pageview/form_submit counts.
 *   @mobile  editor and hosted page at 390px wide, no horizontal page scroll.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

const api = (slug: string, p: string) => `/api/w/${slug}/marketing/${p}`;
async function call<T = any>(r: APIRequestContext, slug: string, method: string, p: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(api(slug, p), { method, data, headers: { "content-type": "application/json" }, timeout: 120_000 });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), JSON.stringify(body)).toBe(expectStatus);
  else expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
/** App-relative path of an absolute public URL (the server may advertise another origin). */
const rel = (absolute: string) => { const u = new URL(absolute, "http://x"); return u.pathname + u.search; };
async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 15): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
async function noHorizontalScroll(page: Page) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `page scrolls sideways: ${sw} > ${cw}`).toBeLessThanOrEqual(cw + 1);
}
const pages = (slug: string) => [`/w/${slug}/marketing/sites`];

/** Site + landing page with the site's contact form, published, through the api (shape the email area also uses). */
async function publishedLanding(r: APIRequestContext, slug: string, name: string) {
  const created = await call<{ site: { id: string; slug: string }; homePageId: string; formId: string }>(r, slug, "POST", "sites", { name });
  const { page } = await call<{ page: { id: string } }>(r, slug, "POST", "pages", {
    siteId: created.site.id, title: "Spring offer", path: "/spring-offer", kind: "landing", metaDescription: "Spring lawn care from $199.",
    blocks: [
      { type: "hero", heading: "Spring lawn care", subheading: "Book a free quote this week.", ctaLabel: "Get a quote", ctaHref: "#form" },
      { type: "text", heading: "What you get", body: "Mowing, edging and a tidy finish." },
      { type: "form", formId: created.formId, heading: "Get a quote" },
    ],
  }, 201);
  const pub = await call<{ page: { id: string; url: string; status: string }; siteLive: boolean; warnings: string[] }>(r, slug, "POST", `pages/${page.id}/publish`);
  expect(pub.page.status).toBe("published");
  expect(pub.siteLive).toBe(true);
  return { ...created, pageId: page.id, url: pub.page.url };
}

test.describe("website (desktop)", () => {
  test.describe.configure({ mode: "serial", timeout: 240_000 });
  let page: Page;
  let slug = "";
  let siteId = "", formId = "", landingId = "", landingUrl = "";
  const id = uid();

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000); // sign-up compiles several routes on a cold, shared dev server
    page = await (await browser.newContext()).newPage();
    ({ slug } = await signUpWithWorkspace(page, { apps: ["marketing"] }));
    await warmUp(page.request, pages(slug));
  });
  test.afterAll(async () => page?.close());

  test("create a site from the empty state, edit and publish the home page", async () => {
    await page.goto(`/w/${slug}/marketing/sites`);
    await expect(page.getByRole("heading", { name: "No website yet" })).toBeVisible();
    await page.getByRole("button", { name: "Create your site" }).click();
    await page.getByLabel("Site name").fill(`Bakery ${id}`);
    await expect(page.getByLabel("Web address")).toHaveValue(`bakery-${id}`);
    await page.getByRole("button", { name: "Create site" }).click();
    await page.waitForURL(/\/marketing\/sites\/[0-9a-f-]{36}\/pages\/[0-9a-f-]{36}$/, { timeout: 90_000 });
    siteId = page.url().split("/sites/")[1]!.split("/")[0]!;

    // editor: blocks + preview; edit the hero heading, save, publish
    await expect(page.getByRole("heading", { level: 1, name: `Bakery ${id}` })).toBeVisible();
    await expect(page.getByText("Draft", { exact: true })).toBeVisible();
    // starter instructions are marked and must be finished (or removed) before publishing
    await expect(page.getByText("Finish this text").first()).toBeVisible();
    await page.getByRole("button", { name: "Remove Features block" }).click();
    await page.getByRole("button", { name: "Remove Text block" }).click();
    await page.getByRole("button", { name: /^Hero/ }).click();
    await page.getByLabel("Heading", { exact: true }).fill(`Fresh bread ${id}`);
    await page.getByLabel("Short pitch").fill("Sourdough and rye, baked every morning.");
    await expect(page.getByText("Finish this text")).toHaveCount(0);
    await expect(page.frameLocator('iframe[title="Page preview"]').getByRole("heading", { name: `Fresh bread ${id}` })).toBeVisible();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved.")).toBeVisible();
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByText("Live", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("link", { name: /View live page/ })).toBeVisible();

    const { site, pages: list } = await call(page.request, slug, "GET", `sites/${siteId}`);
    expect(site.status).toBe("published");
    expect(site.noindex).toBe(true);
    expect(list[0].path).toBe("/");
    expect(list[0].status).toBe("published");
    expect(JSON.stringify(list[0].publishedBlocks)).toContain(`Fresh bread ${id}`);
  });

  test("site screens: pages, forms, form detail, settings", async () => {
    await page.goto(`/w/${slug}/marketing/sites`);
    await expect(page.getByRole("link", { name: new RegExp(`Bakery ${id}`) })).toBeVisible();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();

    await page.goto(`/w/${slug}/marketing/sites/${siteId}`);
    await expect(page.getByRole("heading", { name: `Bakery ${id}` })).toBeVisible();
    await expect(page.getByRole("link", { name: /Bakery .* Home page/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "New page" })).toBeVisible();

    await page.getByRole("link", { name: /^Forms/ }).click();
    await page.waitForURL(/\/forms$/);
    const formLink = page.getByRole("link", { name: new RegExp(`Contact form \\(Bakery ${id}\\)`) });
    await expect(formLink).toBeVisible();
    await formLink.click();
    await page.waitForURL(/\/forms\/[0-9a-f-]{36}$/);
    formId = page.url().split("/forms/")[1]!;
    await expect(page.getByText("No responses yet.", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Form name")).toHaveValue(`Contact form (Bakery ${id})`);
    // inline validation: an email field is required
    await page.locator("#f-1-type").selectOption("text");
    await page.getByRole("button", { name: "Save form" }).click();
    await expect(page.locator('[role=\"alert\"]:not(#__next-route-announcer__)')).toContainText(/email/i);
    await page.reload();
    await page.getByLabel("Thank-you message").fill(`Thanks ${id}! We will call you back.`);
    await page.getByRole("button", { name: "Save form" }).click();
    await expect(page.getByText("Form saved.")).toBeVisible();
    const { form } = await call(page.request, slug, "GET", `forms/${formId}`);
    expect(form.successMessage).toBe(`Thanks ${id}! We will call you back.`);

    await page.goto(`/w/${slug}/marketing/sites/${siteId}/settings`);
    await expect(page.getByLabel("Site name")).toHaveValue(`Bakery ${id}`);
    await page.getByLabel("Footer text").fill(`© Bakery ${id}`);
    await page.getByRole("button", { name: "Add link" }).click();
    await page.getByLabel("Link 1 label").fill("Offer");
    await page.getByLabel("Link 1 goes to").fill("/spring-offer");
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByText("Settings saved.")).toBeVisible();
    const after = await call(page.request, slug, "GET", `sites/${siteId}`);
    expect(after.site.footerText).toBe(`© Bakery ${id}`);
    expect(after.site.nav).toEqual([{ label: "Offer", href: "/spring-offer" }]);
  });

  test("F2: landing page with the form, published; public URL renders, noindex", async () => {
    const r = page.request;
    const { page: p } = await call(r, slug, "POST", "pages", {
      siteId, title: "Spring offer", path: "/spring-offer", kind: "landing",
      blocks: [
        { type: "hero", heading: `Spring offer ${id}`, subheading: "Two loaves for one.", ctaLabel: "Claim it", ctaHref: "#form" },
        { type: "form", formId, heading: "Claim the offer" },
      ],
    }, 201);
    landingId = p.id;
    // publish checks block an unknown form
    await call(r, slug, "PATCH", `pages/${landingId}`, { blocks: [{ type: "form", formId: "00000000-0000-4000-8000-000000000000" }] }, 400);
    const pub = await call(r, slug, "POST", `pages/${landingId}/publish`);
    landingUrl = pub.page.url;
    expect(pub.siteLive).toBe(true);

    // the form reports the pages that hold it (draft + published), and cannot be deleted while placed
    const used = await call<{ usedOn: Array<{ pageId: string; path: string }> }>(r, slug, "GET", `forms/${formId}`);
    expect(used.usedOn.map((u) => u.path)).toEqual(expect.arrayContaining(["/spring-offer"]));
    expect(used.usedOn.find((u) => u.path === "/spring-offer")?.pageId).toBe(landingId);
    const blocked = await call(r, slug, "DELETE", `forms/${formId}`, undefined, 400);
    expect(JSON.stringify(blocked)).toContain("Remove it from");
    await page.goto(`/w/${slug}/marketing/sites/${siteId}/forms/${formId}`);
    await expect(page.getByText(/^On .*\/spring-offer/)).toBeVisible();
    await expect(page.getByText("Not on any page yet", { exact: false })).toHaveCount(0);

    // editor shows it live
    await page.goto(`/w/${slug}/marketing/sites/${siteId}/pages/${landingId}`);
    await expect(page.getByText("Live", { exact: true })).toBeVisible();

    const pub2 = await page.context().newPage();
    const res = await pub2.goto(rel(landingUrl));
    expect(res?.status()).toBe(200);
    await expect(pub2.getByRole("heading", { name: `Spring offer ${id}` })).toBeVisible();
    await expect(pub2.getByRole("button", { name: "Send" })).toBeVisible();
    await expect(pub2.locator('meta[name="robots"]').first()).toHaveAttribute("content", /noindex/);
    await expect(pub2.locator("header.site nav")).toHaveCount(0); // landing pages hide the menu
    await expect(pub2).toHaveTitle(/^Spring offer · Bakery /); // server-rendered (contract v1 publicPageMetadata)
    await expect(pub2.locator('meta[name="robots"]')).toHaveCount(1);
    await pub2.close();

    // home page shows the menu from settings, linking to the public offer page
    const home = await page.context().newPage();
    await home.goto(rel(pub.page.url.replace(/\/spring-offer$/, "")));
    await expect(home.getByRole("link", { name: "Offer" })).toHaveAttribute("href", /\/s\/bakery-[^/]+\/spring-offer$/);
    await home.close();

    // unpublished pages are not reachable
    const draft = await call(r, slug, "POST", "pages", { siteId, title: "Secret", path: "/secret" }, 201);
    const gone = await page.request.get(rel(landingUrl.replace(/spring-offer$/, "secret")));
    expect(await gone.text()).toContain("This page is not available");
    expect(draft.page.status).toBe("draft");
    // starter instructions never reach visitors: publishing unedited starter text is refused with the blocks named
    const refused = await call(r, slug, "POST", `pages/${draft.page.id}/publish`, undefined, 400);
    expect(JSON.stringify(refused)).toContain("still has example text");
  });

  test("F3: visitor sends the form; submission, contact, consent and counts verified through the api", async () => {
    const r = page.request;
    const email = `visitor-${id}@example.com`;
    const visitor = await page.context().browser()!.newContext({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" });
    const v = await visitor.newPage();
    await v.goto(rel(landingUrl));
    await v.getByLabel("Name").fill("Ana Visitor");
    await v.getByRole("textbox", { name: "Email", exact: true }).fill(email);
    await v.getByLabel("Message").fill(`Two loaves please ${id}`);
    await v.getByLabel(/occasional news/).check();
    await v.waitForTimeout(2600); // a person takes a few seconds; faster posts count as spam (time-to-fill)
    await v.getByRole("button", { name: "Send" }).click();
    await v.waitForURL(/submitted=/);
    await expect(v.getByRole("status")).toContainText(`Thanks ${id}!`);

    // the same post, replayed in the exact shape the page's form sends (urlencoded, field names from the markup)
    await v.goto(rel(landingUrl));
    const action = await v.locator("form").getAttribute("action");
    const names = await v.locator("form [name]").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).name));
    expect(names).toEqual(expect.arrayContaining(["_form", "_ts", "name", "email", "message", "_consent", "_hp"]));
    const tsValue = await v.locator('form input[name="_ts"]').getAttribute("value");
    const email2 = `replay-${id}@example.com`;
    await v.waitForTimeout(2100); // the page's signed render time must be >= 2 s old
    const replay = await visitor.request.post(rel(action!), {
      form: { _form: formId, _ts: tsValue!, name: "Bo Replay", email: email2, message: "No news please", _hp: "" },
      headers: { referer: new URL(landingUrl).toString() }, maxRedirects: 0,
    });
    expect(replay.status()).toBe(303);
    expect(replay.headers().location).toContain(`submitted=${formId}`);
    // posted with no render time, or with a fresh one straight away: nothing stored, the form asks to send again
    const noTs = await visitor.request.post(rel(action!), {
      form: { _form: formId, name: "No Timer", email: `nots-${id}@example.com`, message: "spam", _hp: "" }, maxRedirects: 0,
    });
    expect(noTs.status()).toBe(303);
    expect(noTs.headers().location).toContain("reason=again");
    // a fresh render posted straight away: only assertable when the render->post gap is clearly under the 2 s floor
    // (the shared dev server can take ~2 s to serve a page; staging serves it in well under 1 s)
    const t0 = Date.now();
    const fresh = (await (await visitor.request.get(rel(landingUrl))).text()).match(/name="_ts" value="([^"]+)"/)?.[1];
    const signedBy = Date.now(); // the render time is signed during that GET, so time the retry from its end
    expect(fresh, "hosted form carries a signed render time").toBeTruthy();
    if (Date.now() - t0 < 1000) {
      const fast = await visitor.request.post(rel(action!), {
        form: { _form: formId, _ts: fresh!, name: "Fast Bot", email: `bot-${id}@example.com`, message: "spam", _hp: "" },
        headers: { referer: new URL(landingUrl).toString() }, maxRedirects: 0,
      });
      expect(fast.headers().location).toContain("reason=fast");
      expect(fast.headers().location).toContain("ts=");
    } else test.info().annotations.push({ type: "skipped-check", description: `fast-post check skipped: page took ${Date.now() - t0} ms` });
    // the too-fast retry page keeps the first render time (timing-independent check), so a quick autofill user
    // is not refused twice; a forged ts is ignored
    const retryUrl = new URL(landingUrl);
    retryUrl.search = new URLSearchParams({ error: formId, reason: "fast", ts: fresh! }).toString();
    const retryHtml = await (await visitor.request.get(rel(retryUrl.toString()))).text();
    expect(retryHtml).toContain("before the page was ready");
    const retryTs = retryHtml.match(/name="_ts" value="([^"]+)"/)?.[1];
    expect(retryTs, "retry page reuses the first render time").toBe(fresh);
    retryUrl.search = new URLSearchParams({ error: formId, reason: "fast", ts: "forged.token" }).toString();
    const forged = (await (await visitor.request.get(rel(retryUrl.toString()))).text()).match(/name="_ts" value="([^"]+)"/)?.[1];
    expect(forged).toBeTruthy();
    expect(forged).not.toBe("forged.token");
    await new Promise((res) => setTimeout(res, Math.max(0, 2100 - (Date.now() - signedBy))));
    const retry = await visitor.request.post(rel(action!), {
      form: { _form: formId, _ts: retryTs!, name: "Quick Fill", email: `quick-${id}@example.com`, message: "autofill", _hp: "" },
      headers: { referer: new URL(landingUrl).toString() }, maxRedirects: 0,
    });
    expect(retry.headers().location).toContain(`submitted=${formId}`);
    await v.goto(rel(noTs.headers().location!));
    await expect(v.locator('[role="alert"]:not(#__next-route-announcer__)')).toContainText("Please fill in the form again and press send");
    // invalid post comes back to the page with an inline error
    const bad = await visitor.request.post(rel(action!), { form: { _form: formId, _ts: tsValue!, name: "", email: "nope", _hp: "" }, maxRedirects: 0 });
    expect(bad.status()).toBe(303);
    await v.goto(rel(bad.headers().location!));
    await expect(v.locator('[role=\"alert\"]:not(#__next-route-announcer__)')).toContainText("Please check: Name, Email.");
    await visitor.close();

    const subs = await call<{ submissions: any[] }>(r, slug, "GET", `forms/${formId}/submissions`);
    const mine = subs.submissions.find((s) => s.data.email === email);
    const theirs = subs.submissions.find((s) => s.data.email === email2);
    expect(mine, JSON.stringify(subs)).toBeTruthy();
    expect(theirs).toBeTruthy();
    expect(subs.submissions).toHaveLength(3); // ours, the replay, and the quick-fill retry
    expect(mine.consentGiven).toBe(true);
    expect(mine.pageId).toBe(landingId);
    expect(mine.data.message).toBe(`Two loaves please ${id}`);
    expect(theirs.consentGiven).toBe(false);
    const one = await call(r, slug, "GET", `submissions/${mine.id}`);
    expect(one.submission.contact.email).toBe(email);
    expect(one.submission.contact.name).toBe("Ana Visitor");
    expect(one.submission.contact.consent).toBe("subscribed");
    const two = await call(r, slug, "GET", `submissions/${theirs.id}`);
    expect(two.submission.contact.consent).not.toBe("subscribed");

    const stats = await eventually(() => call(r, slug, "GET", `pages/${landingId}`), (d: any) => d.stats.visits >= 1 && d.stats.submissions >= 3);
    expect(stats.stats.visits).toBeGreaterThanOrEqual(1);
    expect(stats.stats.submissions).toBe(3);


    // responses visible on the form screen
    await page.goto(`/w/${slug}/marketing/sites/${siteId}/forms/${formId}`);
    await expect(page.getByText(email).first()).toBeVisible();
    await page.getByText(email).first().click();
    await expect(page.getByText(`Two loaves please ${id}`)).toBeVisible();

    // An anonymous form post cannot re-subscribe someone who unsubscribed (independent review finding, 2026-11-20).
    const unsub = await r.post(`/api/w/${slug}/marketing/email/contacts/${one.submission.contact.id}/unsubscribe`);
    expect(unsub.ok(), await unsub.text()).toBeTruthy();
    // JSON posts get no shortcut. Not from a live page showing the form -> 404; no signed render time -> 400.
    const jsonEmail = `json-${id}@example.com`;
    const noPage = await r.post(`/api/public/${slug}/marketing/f`, { data: { formId, name: "Json Bot", email: jsonEmail, message: "x", _consent: "yes" } });
    expect(noPage.status(), await noPage.text()).toBe(404);
    const noTsJson = await r.post(rel(action!), { data: { formId, name: "Json Bot", email: jsonEmail, message: "x", _consent: "yes" } });
    expect(noTsJson.status(), await noTsJson.text()).toBe(400);
    const forgedJson = await r.post(rel(action!), { data: { formId, _ts: "forged.token", name: "Json Bot", email: jsonEmail, message: "x", _consent: "yes" } });
    expect(forgedJson.status()).toBe(400);
    // ... and a render time already used (tsValue went with the replay above) stores nothing: one page load, one post
    // (the answer is "sent", as for a double click, since the first post was stored).
    const reused = await r.post(rel(action!), { data: { formId, _ts: tsValue!, name: "Json Bot", email: jsonEmail, message: "x", _consent: "yes", _hp: "" } });
    expect(reused.status(), await reused.text()).toBe(200);
    // A JSON post shaped like the page's form (page + a fresh render time >= 2 s) is accepted ...
    const freshTs = (await (await r.get(rel(landingUrl))).text()).match(/name="_ts" value="([^"]+)"/)?.[1];
    expect(freshTs).toBeTruthy();
    await new Promise((res) => setTimeout(res, 2100));
    const again = await r.post(rel(action!), { data: { formId, _ts: freshTs!, name: "Mallory Changed", email, phone: "+1 555 0100", message: "again", _consent: "yes", _hp: "" } });
    expect(again.status(), await again.text()).toBe(200);
    // ... but cannot re-subscribe someone who unsubscribed (review 2026-11-20) nor edit an existing person:
    // the typed values stay on the submission row only.
    const after = await call(r, slug, "GET", `submissions/${mine.id}`);
    expect(after.submission.contact.consent).toBe("unsubscribed");
    expect(after.submission.contact.name).toBe("Ana Visitor");
    const subs2 = await call<{ submissions: any[] }>(r, slug, "GET", `forms/${formId}/submissions`);
    expect(subs2.submissions).toHaveLength(4);
    const kept = subs2.submissions.find((s) => s.data.message === "again");
    expect(kept?.data.name).toBe("Mallory Changed");
    expect(kept?.contactId).toBe(one.submission.contact.id);
    expect(subs2.submissions.some((s) => s.data.email === jsonEmail)).toBe(false);
  });
});

test.describe("website (mobile)", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test.describe.configure({ timeout: 420_000 });

  test("editor and hosted page at 390px, no sideways scroll @mobile", async ({ page }) => {
    const { slug } = await signUpWithWorkspace(page, { apps: ["marketing"] });
    const id = uid();
    const made = await publishedLanding(page.request, slug, `Lawn ${id}`);

    await page.goto(`/w/${slug}/marketing/sites/${made.site.id}/pages/${made.pageId}`);
    await expect(page.getByRole("heading", { level: 1, name: "Spring offer" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Hero/ }).click();
    await expect(page.getByLabel("Heading", { exact: true })).toBeVisible();
    await noHorizontalScroll(page);
    const box = await page.getByRole("button", { name: "Save draft" }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);

    await page.goto(`/w/${slug}/marketing/sites`);
    await expect(page.getByRole("link", { name: new RegExp(`Lawn ${id}`) })).toBeVisible();
    await noHorizontalScroll(page);

    await page.goto(rel(made.url));
    await expect(page.getByRole("heading", { name: "Spring lawn care" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
    await noHorizontalScroll(page);
  });
});
