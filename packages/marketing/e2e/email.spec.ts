/**
 * Email area end to end (F4 broadcast, F5 nurture sequence from a real website form, F6 tracking + unsubscribe),
 * through the same HTTP endpoints the UI calls, against a real server + dev DB. Every link (click, unsubscribe)
 * is taken from the recorded email body, never minted test-side (end-to-end rule).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

/** Like helpers.drainJobs, but scoped to this suite's workspace: the shared dev DB holds other suites' due jobs. */
async function drainJobs(request: APIRequestContext) {
  const r = await request.post(`/api/core/dev/drain${slug ? `?workspace=${encodeURIComponent(slug)}` : ""}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!r.ok()) throw new Error(`drain failed: ${r.status()} ${await r.text()}`);
  return (await r.json()) as { enqueued: number; ran: number; failed: number };
}

test.describe.configure({ mode: "serial", timeout: 300_000 });

let page: Page;
let slug = "";
let ownerEmail = "";
const api = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
async function call<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown, expectStatus?: number, base = api): Promise<T> {
  const res = await r.fetch(base(p), { method, data: data === undefined ? undefined : data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), JSON.stringify(body)).toBe(expectStatus);
  else expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const sitesApi = (p: string) => `/api/w/${slug}/marketing/${p}`;
/** Jobs and event deliveries run after the response: drain + poll until the effect is visible. */
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 15): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drainJobs(r); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
const rel = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };
// Click links sit under the sites prefix s/-/c (never a redirector on the app origin when ONE_SITES_HOST is set).
const linkIn = (text: string, kind: "c" | "u") => text.match(new RegExp(`https?://\\S+/marketing/${kind === "c" ? "s/-/c" : kind}/[A-Za-z0-9._~%-]+`))?.[0] ?? null;

const id = uid();
const A = `ana-${id}@example.com`, B = `bo-${id}@example.com`, P = `pending-${id}@example.com`, X = `x-${id}@notallowed.test`;
let tplId = "", contactA = "";

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  await page.goto("/signup");
  await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => undefined); // let the client bundle compile + hydrate once
  const s = await signUpWithWorkspace(page, { apps: ["marketing"] });
  slug = s.slug;
  ownerEmail = s.user.email;
  await warmUp(page.request, [`/w/${slug}/marketing/email`, api("options"), `/w/${slug}/marketing/email/templates`]);
});
test.afterAll(async () => page?.close());

test("F4: email + test send + broadcast; consent and test-recipient rules skip people", async () => {
  const r = page.request;
  await call(r, "PATCH", "settings", { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  contactA = (await call(r, "POST", "contacts", { email: A.toUpperCase(), name: "Ana", consent: "express" })).contact.id;
  await call(r, "POST", "contacts", { email: B, consent: "implied", tags: "customer" });
  await call(r, "POST", "contacts", { email: P, consent: "none" });
  await call(r, "POST", "contacts", { email: X, consent: "express" });
  await call(r, "POST", "contacts", { email: "nobody", consent: "express" }, 400);
  await call(r, "POST", "contacts", { email: `c-${id}@example.com` }, 400); // consent choice is required

  const t = await call(r, "POST", "templates", {
    name: `Spring ${id}`, subject: `Spring offer ${id}`, preheader: "20% off",
    blocks: [{ type: "heading", text: "Spring is here" }, { type: "text", body: "Hi,\n\nTune-ups are 20% off." }, { type: "button", label: "Book now", href: `https://example.com/book?ref=${id}` }],
  }, 201);
  tplId = t.template.id;
  const prev = await call(r, "POST", "templates/preview", { subject: "x", blocks: t.template.blocks });
  expect(prev.html).toContain("Spring is here");
  expect(prev.html).toContain("12 Main St");
  await call(r, "POST", `templates/${tplId}/test`, {});
  expect((await outboxFor(r, ownerEmail)).filter((m) => m.subject === `[Test] Spring offer ${id}`)).toHaveLength(1);

  const b = (await call(r, "POST", "broadcasts", { name: `March ${id}`, templateId: tplId }, 201)).broadcast;
  const detail = await call(r, "GET", `broadcasts/${b.id}`);
  expect(detail.problems).toEqual([]);
  expect(detail.estimate.willSend).toBe(2); // A + B (X is not a test recipient; P has no consent so is not in "Everyone subscribed")
  expect(detail.estimate.reasons.not_on_staging_allowlist).toBe(1);
  await call(r, "POST", `broadcasts/${b.id}/send`, {});
  const sent = await eventually(r, () => call(r, "GET", `broadcasts/${b.id}`), (d) => d.broadcast.status === "sent");
  expect(sent.broadcast.status).toBe("sent");
  expect(sent.broadcast.counts.sent).toBe(2);
  expect(sent.broadcast.counts.suppressed).toBe(1);
  const skipped = sent.messages.find((m: any) => m.to === X);
  expect(skipped.status).toBe("suppressed");
  expect(skipped.reason).toBe("not_on_staging_allowlist");

  const mail = (await outboxFor(r, A)).filter((m) => m.subject === `Spring offer ${id}`);
  expect(mail).toHaveLength(1);
  expect(mail[0]!.body).toContain("12 Main St");
  expect(linkIn(mail[0]!.body, "c")).toBeTruthy();
  expect(linkIn(mail[0]!.body, "u")).toBeTruthy();
  expect(mail[0]!.body).not.toContain(`https://example.com/book?ref=${id}`); // the text link is tracked too
  expect(await outboxFor(r, P)).toHaveLength(0);

  // The broadcast screen shows the result.
  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b.id}`);
  await expect(page.getByRole("heading", { name: `March ${id}` })).toBeVisible();
  await expect(page.getByTestId("recipients")).toContainText("Not on the test recipients list");
});

test("F6: click redirect, open pixel, unsubscribe page + one-click; later sends skip the person", async () => {
  const r = page.request;
  const mail = (await outboxFor(r, A)).find((m) => m.subject === `Spring offer ${id}`)!;
  const click = linkIn(mail.body, "c")!;
  const unsub = linkIn(mail.body, "u")!;

  const res = await r.get(rel(click), { maxRedirects: 0 });
  expect(res.status()).toBe(302);
  expect(res.headers()["location"]).toBe(`https://example.com/book?ref=${id}`);
  // emails sent before the move carry /c/ links: they still work (with ONE_SITES_HOST set the app origin hands them to the sites host)
  const legacy = await r.get(rel(click).replace("/marketing/s/-/c/", "/marketing/c/"), { maxRedirects: 0 });
  expect(legacy.status()).toBe(302);
  const tampered = await r.get(rel(click).replace(/.$/, (c) => (c === "A" ? "B" : "A")), { maxRedirects: 0 });
  expect(tampered.status()).toBe(404);
  const pixel = await r.get(`/api/public/${slug}/marketing/o/not-a-token`);
  expect(pixel.status()).toBe(200);
  expect(pixel.headers()["content-type"]).toBe("image/gif");

  const b = (await call(r, "GET", "broadcasts")).broadcasts.find((x: any) => x.name === `March ${id}`);
  const after = await call(r, "GET", `broadcasts/${b.id}`);
  const msgA = after.messages.find((m: any) => m.to === A);
  expect(msgA.clickedAt).toBeTruthy();
  expect(msgA.openedAt).toBeTruthy(); // a click proves an open
  expect(after.broadcast.counts.clicked).toBe(1);

  // Unsubscribe page: one button, then "You're unsubscribed".
  await page.goto(rel(unsub));
  await expect(page.getByRole("heading", { name: /Unsubscribe from/ })).toBeVisible();
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(page.getByRole("heading", { name: "You're unsubscribed" })).toBeVisible();
  const c = await call(r, "GET", `contacts/${contactA}`);
  expect(c.contact.consent).toBe("unsubscribed");

  // RFC 8058 one-click POST (what mailbox providers send) for B, using B's own link.
  const mailB = (await outboxFor(r, B)).find((m) => m.subject === `Spring offer ${id}`)!;
  const oneClick = rel(linkIn(mailB.body, "u")!).replace(/^\/p\//, "/api/public/");
  const oc = await r.post(oneClick, { form: { "List-Unsubscribe": "One-Click" } });
  expect(oc.status()).toBe(200);
  const listB = await call(r, "GET", `contacts?q=${encodeURIComponent(B)}`);
  expect(listB.contacts[0].consent).toBe("unsubscribed");
  expect((await r.post(oneClick.replace(/.$/, "x"), { form: { "List-Unsubscribe": "One-Click" } })).status()).toBe(400);

  // A list segment with both: the next broadcast skips them as unsubscribed.
  const seg = (await call(r, "POST", "segments", { name: `Testers ${id}`, kind: "static" }, 201)).segment;
  expect((await call(r, "POST", `segments/${seg.id}/members`, { emails: `${A}, ${B}` })).added).toBe(2);
  const b2 = (await call(r, "POST", "broadcasts", { name: `Follow-up ${id}`, templateId: tplId, segmentId: seg.id, subjectOverride: `Last chance ${id}` }, 201)).broadcast;
  // both are unsubscribed: the screen counts them as skipped and "send now" is refused (nobody would get it)
  const view = await call(r, "GET", `broadcasts/${b2.id}`);
  expect(view.estimate).toMatchObject({ total: 2, willSend: 0, skipped: 2 });
  const refused = await call(r, "POST", `broadcasts/${b2.id}/send`, {}, 400);
  expect(refused.error).toContain("Nobody in this group can get email");
  expect((await call(r, "GET", `broadcasts/${b2.id}`)).broadcast.status).toBe("draft");
  expect((await outboxFor(r, A)).filter((m) => m.subject === `Last chance ${id}`)).toHaveLength(0);
});

test("W2: 'Send now' in the browser updates the screen without a manual reload", async () => {
  const r = page.request;
  await call(r, "POST", "contacts", { email: `bs-${id}@example.com`, consent: "express" }); // F6 unsubscribed the others
  const b = (await call(r, "POST", "broadcasts", { name: `Browser send ${id}`, templateId: tplId }, 201)).broadcast;
  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b.id}`);
  const main = page.locator("main");
  await expect(main.getByText("Draft", { exact: true }).first()).toBeVisible();
  await main.getByRole("button", { name: "Send now" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Send now" }).click();
  // The test never reloads: the page must show the new status by itself.
  await expect(main.getByText(/^(Sending|Sent)$/).first()).toBeVisible({ timeout: 30_000 });
  await expect(main.getByRole("button", { name: "Send now" })).toHaveCount(0);
  await expect(main.getByText("Draft", { exact: true })).toHaveCount(0);
  // W2 checker 3 J5: the send finishes as a background job; the screen must move on from "Sending" to "Sent"
  // by itself (it stayed "Sending" until a manual reload).
  await expect.poll(async () => (await call(r, "GET", `broadcasts/${b.id}`)).broadcast.status, { timeout: 60_000 }).toBe("sent");
  await expect(main.getByText("Sent", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  await expect(main.getByText("Sending", { exact: true })).toHaveCount(0, { timeout: 10_000 });
  await expect(main.getByText("still sending")).toHaveCount(0);
});

test("F5: a real website form submission starts a 3-email sequence; first email goes out", async () => {
  const r = page.request;
  const steps = [];
  for (const n of [1, 2, 3]) {
    const t = await call(r, "POST", "templates", { name: `Welcome ${n} ${id}`, subject: `Welcome ${n} ${id}`, blocks: [{ type: "text", body: `Email ${n}` }] }, 201);
    steps.push(t.template.id);
  }
  const site = await call(r, "POST", "sites", { name: `Shop ${id}`, slug: `shop-${id}` }, 201, sitesApi);
  // the starter home page holds example text that cannot be published; write real copy first
  await call(r, "PATCH", `pages/${site.homePageId}`, { blocks: [
    { type: "hero", heading: `Shop ${id}`, subheading: "Fresh flowers, delivered locally.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId: site.formId, heading: "Get in touch" }] }, undefined, sitesApi);
  await call(r, "POST", `pages/${site.homePageId}/publish`, {}, undefined, sitesApi);
  const seq = await call(r, "POST", "sequences", {
    name: `Welcome ${id}`, trigger: { type: "form", formId: site.formId },
    steps: [{ templateId: steps[0], delayMinutes: 0 }, { templateId: steps[1], delayMinutes: 2 * 1440 }, { templateId: steps[2], delayMinutes: 5 * 1440 }],
  }, 201);
  const sid = seq.sequence.id;
  await call(r, "POST", `sequences/${sid}/activate`, {});

  // A visitor fills in the published form in a browser (exact shape the browser sends).
  const D = `dee-${id}@example.com`;
  const visitor = await page.context().browser()!.newPage();
  // Public links are absolute to the configured app URL; when this server runs elsewhere, send them here unchanged.
  const appOrigin = new URL(site.site.url).origin;
  const here = new URL(process.env.ONE_E2E_URL || "http://localhost:3177").origin;
  if (appOrigin !== here) await visitor.route(`${appOrigin}/**`, (route) => route.continue({ url: here + route.request().url().slice(appOrigin.length) }));
  await visitor.goto(rel(site.site.url));
  await visitor.getByLabel("Name").fill("Dee");
  await visitor.getByRole("textbox", { name: "Email", exact: true }).fill(D);
  await visitor.getByLabel(/news and offers/).check();
  await visitor.waitForTimeout(2600); // time-to-fill: a person takes a few seconds
  // The form posts to /api/public/.../f and answers 303 back to the page (absolute app URL, which may be another host here).
  const [posted] = await Promise.all([
    visitor.waitForResponse((res) => res.request().method() === "POST" && /\/marketing\/f(\?|$)/.test(new URL(res.url()).pathname + new URL(res.url()).search)),
    visitor.getByRole("button", { name: "Send" }).click(),
  ]);
  expect(posted.status()).toBe(303);
  expect(posted.headers()["location"]).toContain("submitted=");
  await visitor.close();

  const s = await eventually(r, () => call(r, "GET", `sequences/${sid}`), (d) => d.enrollments.some((e: any) => e.email === D && e.stepsSent === 1));
  const e = s.enrollments.find((x: any) => x.email === D);
  expect(e.status).toBe("active");
  expect(e.stepsSent).toBe(1);
  expect(new Date(e.nextRunAt).getTime()).toBeGreaterThan(Date.now() + 1.9 * 86_400_000);
  const mail = await outboxFor(r, D);
  expect(mail.filter((m) => m.subject === `Welcome 1 ${id}`)).toHaveLength(1);
  expect(mail.filter((m) => m.subject === `Welcome 2 ${id}`)).toHaveLength(0);

  // The person unsubscribes from that email: they leave the sequence.
  await r.post(rel(linkIn(mail[0]!.body, "u")!).replace(/^\/p\//, "/api/public/"), { form: { "List-Unsubscribe": "One-Click" } });
  const s2 = await call(r, "GET", `sequences/${sid}`);
  expect(s2.enrollments.find((x: any) => x.email === D).status).toBe("exited");

  await page.goto(`/w/${slug}/marketing/email/sequences/${sid}`);
  await expect(page.getByTestId("step-stats-0")).toContainText("1 sent");
});

test("editor: write an email in the browser with a live preview", async () => {
  await page.goto(`/w/${slug}/marketing/email/templates`);
  await page.getByRole("button", { name: "New email" }).click();
  await page.waitForURL(/\/email\/templates\/[0-9a-f-]{36}$/);
  await page.getByLabel("Subject line").fill(`Browser made ${id}`);
  await page.getByLabel("Headline").first().fill(`Hello from the editor ${id}`);
  await expect(page.frameLocator('iframe[title="Email preview"]').getByText(`Hello from the editor ${id}`)).toBeVisible();
  await expect(page.getByText("Draft with AI")).toBeVisible();
  await expect(page.getByText("Drafting emails with AI is an AI feature, coming to paid plans.")).toBeVisible(); // staging has no AI
  await expect(page.getByTestId("ai-closed").getByRole("link", { name: "Ask to be notified" })).toHaveAttribute("href", /\/settings\/ai$/);
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save changes", exact: true })).toBeDisabled(); // nothing left to save
  await expect(page.getByText("All changes saved")).toBeVisible();
  const list = await call(page.request, "GET", "templates");
  expect(list.templates.some((t: any) => t.subject === `Browser made ${id}`)).toBeTruthy();
});

test("W2: an email that still has sample text cannot be sent or scheduled (test sends still work)", async () => {
  const r = page.request;
  const t = await call(r, "POST", "templates", { name: `Starter ${id}`, subject: `Starter ${id}` }, 201); // starter blocks
  const got = await call(r, "GET", `templates/${t.template.id}`);
  expect(got.problems.join(" ")).toContain("sample text");
  await call(r, "POST", `templates/${t.template.id}/test`, {}); // a teammate may preview the draft
  const b = (await call(r, "POST", "broadcasts", { name: `Starter ${id}`, templateId: t.template.id }, 201)).broadcast;
  const detail = await call(r, "GET", `broadcasts/${b.id}`);
  expect(detail.problems.some((p: string) => /Block 1 \(Heading\).*A short, specific headline/.test(p))).toBeTruthy();
  const refused = await call(r, "POST", `broadcasts/${b.id}/send`, {}, 400);
  expect(String(refused.error)).toContain("sample text");
  await call(r, "POST", `broadcasts/${b.id}/send`, { at: new Date(Date.now() + 3600_000).toISOString() }, 400);
  expect((await call(r, "GET", `broadcasts/${b.id}`)).broadcast.status).toBe("draft");
  // After real copy the same broadcast is ready.
  await call(r, "PATCH", `templates/${t.template.id}`, { blocks: [{ type: "heading", text: "Our winter hours" }, { type: "text", body: "Open 9 to 5, Monday to Saturday." }] });
  expect((await call(r, "GET", `broadcasts/${b.id}`)).problems).toEqual([]);
  await call(r, "DELETE", `broadcasts/${b.id}`);
});

test("W2: items that arrived while the app was off: review screen + api", async () => {
  const r = page.request;
  const none = await call(r, "GET", "offline");
  expect(none.open).toBe(0);
  expect(await call(r, "POST", "offline/review", {})).toEqual({ reviewed: 0 });
  await call(r, "POST", `offline/00000000-0000-4000-8000-000000000000/start`, {}, 404);
  await page.goto(`/w/${slug}/marketing/email/offline`);
  await expect(page.getByRole("heading", { name: "While this app was off" })).toBeVisible();
  await expect(page.getByText("All reviewed")).toBeVisible();
  await page.goto(`/w/${slug}/marketing/email`);
  await expect(page.getByTestId("offline-notice")).toHaveCount(0);
});

test("@mobile email screens fit a phone", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  const r = page.request;
  await call(r, "POST", "contacts", { email: `m-${id}@example.com`, name: "Mobile Person With A Rather Long Name", consent: "express", tags: "phone" });
  const t = await call(r, "POST", "templates", { name: `Phone ${id}`, subject: "Hi" }, 201);
  for (const path of ["email", "email/audience", "email/templates", `email/templates/${t.template.id}`, "email/sequences", "email/audience/segments", "email/offline"]) {
    await page.goto(`/w/${slug}/marketing/${path}`);
    await expect(page.getByRole("heading").first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `horizontal scroll on ${path}`).toBeLessThanOrEqual(0);
  }
  await page.goto(`/w/${slug}/marketing/email/audience`);
  await page.getByRole("button", { name: "Add contact" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const box = await page.getByRole("button", { name: "Add contact" }).last().boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
});
