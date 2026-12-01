/**
 * Integrations end to end (the real path a customer takes, through the browser session and core).
 * Local dev slot: npx playwright test packages/integrations/e2e (ONE_E2E_URL=<your dev server URL>, CRON_SECRET for drains).
 * Staging (ONE_INTEGRATIONS_MOCKS=1 there): also runs the QuickBooks sign-in through the test host (needs a public
 * https address for core's token exchange).
 * Xero (NZD demo organisation) and Wave (CAD business) run through the same test host.
 */
import { expect, test, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { drainJobs, signUpWithWorkspace, warmUp } from "../../../tests/helpers";

const api = (page: Page, slug: string, path: string) => `/api/w/${slug}/integrations/${path}`;
const isLocal = () => /127\.0\.0\.1|localhost/.test(process.env.ONE_E2E_URL ?? "http://localhost");
const EVIDENCE = process.env.INT_EVIDENCE_DIR ?? "test-results/integrations-evidence";

async function newWorkspace(page: Page) {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "erp", "marketing", "integrations"] });
  return slug;
}

// Cold dev servers compile each route on first use (30 s+): compile the module API and pages once up front.
test.beforeAll(async ({ request }) => {
  test.setTimeout(400_000);
  await warmUp(request, ["/signup", "/api/w/x/integrations/connections", "/api/public/x/integrations/hooks/" + "A".repeat(43), "/w/x/integrations", "/w/x/integrations/import", "/w/x/integrations/developers"]);
});

test("files: CSV import with mapping, dry run, problems file, export and undo", async ({ page }) => {
  test.setTimeout(240_000);
  const slug = await newWorkspace(page);
  const types = await (await page.request.get(api(page, slug, "files/types?purpose=import"))).json();
  const contact = types.find((t: { ref: string }) => t.ref === "crm.contact");
  expect(contact, JSON.stringify(types.map((t: { ref: string }) => t.ref))).toBeTruthy();
  const csv = "Full name,E-mail,Phone\nAda Lovelace,ada.e2e@example.com,+1 416 555 0101\nGrace Hopper,grace.e2e@example.com,\nBad Row,not-an-email,\n";
  const up = await page.request.post(api(page, slug, "files/imports"), { multipart: { recordRef: "crm.contact", file: { name: "people.csv", mimeType: "text/csv", buffer: Buffer.from(csv) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  expect(s.totalRows).toBe(3);
  expect(Object.values(s.mapping).filter(Boolean).length).toBeGreaterThanOrEqual(2);
  const dry = await (await page.request.post(api(page, slug, `files/imports/${s.id}/run`), { data: { dryRun: true } })).json();
  expect(dry.counts.invalid + (dry.counts.error ?? 0)).toBeGreaterThanOrEqual(1);
  const real = await page.request.post(api(page, slug, `files/imports/${s.id}/run`), { data: { dryRun: false } });
  expect(real.status(), await real.text()).toBe(200);
  const out = await real.json();
  expect(out.counts.created).toBe(2);
  expect(out.errorFileUrl).toBeTruthy();
  const exp = await page.request.get(api(page, slug, "files/export/crm.contact?format=csv"));
  expect(exp.status()).toBe(200);
  const text = await exp.text();
  expect(text).toContain("ada.e2e@example.com");
  expect(text).toContain("grace.e2e@example.com");
  const xl = await page.request.get(api(page, slug, "files/export/crm.contact?format=xlsx"));
  expect(xl.headers()["content-type"]).toContain("spreadsheetml");
  expect((await xl.body()).subarray(0, 2).toString()).toBe("PK");
  // running the same import twice is refused; undo removes what it created
  expect((await page.request.post(api(page, slug, `files/imports/${s.id}/run`), { data: { dryRun: false } })).status()).toBe(400);
  const undo = await (await page.request.post(api(page, slug, `files/imports/${s.id}/undo`), { data: {} })).json();
  expect(undo.removed).toBe(2);
  const after = await (await page.request.get(api(page, slug, "files/export/crm.contact?format=csv"))).text();
  expect(after).not.toContain("ada.e2e@example.com");
});

test("connect: real provider answers for bad keys, plain errors, OAuth begin with own app", async ({ page }) => {
  test.setTimeout(180_000);
  const slug = await newWorkspace(page);
  // Stripe: real call to api.stripe.com through the vault with a well-formed but invalid test key -> plain refusal.
  const st = await page.request.post(api(page, slug, "connect/stripe"), { data: { apiKey: "sk_test_" + "x".repeat(24) } });
  expect(st.status()).toBe(400);
  const stMsg = (await st.json()).error as string;
  expect(stMsg).toMatch(/Stripe/);
  expect(stMsg).not.toMatch(/sk_test_/);
  expect((await (await page.request.post(api(page, slug, "connect/stripe"), { data: { apiKey: "hello" } })).json()).error).toMatch(/starts with sk_ or rk_/);
  // Twilio: same, real api.twilio.com
  const tw = await page.request.post(api(page, slug, "connect/twilio"), { data: { accountSid: "AC" + "0".repeat(32), authToken: "0".repeat(32) } });
  expect(tw.status()).toBe(400);
  expect((await tw.json()).error).toMatch(/Twilio/);
  // nothing half-made is left behind
  expect(await (await page.request.get(api(page, slug, "connections"))).json()).toEqual([]);
  // Google with the workspace's own app: provider URL with PKCE S256 and our callback; secret never in the URL
  const g = await page.request.post(api(page, slug, "connect/google/oauth"), { data: { ownApp: { clientId: "1234567890-e2e.apps.googleusercontent.com", clientSecret: "GOCSPX-e2e-not-real" } } });
  expect(g.status(), await g.text()).toBe(200);
  const url = new URL((await g.json()).url);
  expect(url.host).toBe("accounts.google.com");
  expect(url.searchParams.get("client_id")).toBe("1234567890-e2e.apps.googleusercontent.com");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("redirect_uri")).toMatch(/\/api\/oauth\/callback$/);
  expect(url.toString()).not.toContain("GOCSPX");
  const apps = await (await page.request.get(api(page, slug, "connect/google/apps"))).json();
  expect(apps.length).toBe(1);
  expect(JSON.stringify(apps)).not.toContain("GOCSPX");
  // unknown provider
  expect((await page.request.post(api(page, slug, "connect/hubspot"), { data: {} })).status()).toBe(404);
});

test("webhooks: endpoint add, test event, inbound signed address accepts good and refuses bad signatures", async ({ page }) => {
  test.setTimeout(180_000);
  const slug = await newWorkspace(page);
  expect((await page.request.post(api(page, slug, "webhooks"), { data: { url: "http://example.com/x", events: ["crm.deal.won"] } })).status()).toBe(400);
  const ep = await page.request.post(api(page, slug, "webhooks"), { data: { url: "https://postman-echo.com/post", events: ["crm.contact.created", "crm.deal.won"], description: "e2e" } });
  expect(ep.status(), await ep.text()).toBe(201);
  const { id, secret } = await ep.json();
  expect(secret).toMatch(/^whsec_/);
  const list = await (await page.request.get(api(page, slug, "webhooks"))).json();
  expect(JSON.stringify(list)).not.toContain(secret);
  const t = await (await page.request.post(api(page, slug, `webhooks/${id}/test`), { data: {} })).json();
  expect(t.ok, JSON.stringify(t)).toBe(true);

  // inbound one_hmac address: good signature 200, bad 401, unknown token 404
  const shared = "e2e-shared-secret-" + Date.now();
  const hook = await page.request.post(api(page, slug, "hooks"), { data: { scheme: "one_hmac", signingSecret: shared, recordRef: "crm.contact" } });
  expect(hook.status(), await hook.text()).toBe(201);
  const hookUrl = new URL((await hook.json()).url);
  expect(hookUrl.pathname).toMatch(new RegExp(`^/api/public/${slug}/integrations/hooks/[A-Za-z0-9_-]{40,}$`));
  const body = JSON.stringify({ name: "Zap Person", email: "zap.e2e@example.com", extra: { ignored: true } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", shared).update(`${ts}.${body}`).digest("hex");
  const good = await page.request.post(hookUrl.pathname, { headers: { "content-type": "application/json", "one-signature": `t=${ts},v1=${sig}` }, data: body });
  expect(good.status(), await good.text()).toBe(200);
  expect((await good.json()).counts.created).toBe(1);
  // the same signed request again, or with extra text in the header, is a replay: 200, nothing added
  const again = await page.request.post(hookUrl.pathname, { headers: { "content-type": "application/json", "one-signature": `t=${ts},v1=${sig}` }, data: body });
  expect(again.status(), await again.text()).toBe(200);
  expect((await again.json()).message).toContain("already received");
  const padded = await page.request.post(hookUrl.pathname, { headers: { "content-type": "application/json", "one-signature": `t=${ts},v1=${sig},v1=00` }, data: body });
  expect(padded.status(), await padded.text()).toBe(200);
  expect((await padded.json()).counts).toBeUndefined();
  // Twilio signing cannot make a record address (no timestamp or event id)
  const tw = await page.request.post(api(page, slug, "hooks"), { data: { scheme: "twilio", signingSecret: shared, recordRef: "crm.contact" } });
  expect(tw.status(), await tw.text()).toBe(400);
  const hooks = await (await page.request.get(api(page, slug, "hooks"))).json();
  expect(hooks.length).toBe(1);
  expect(JSON.stringify(hooks)).not.toContain(hookUrl.pathname.split("/").pop()!);
  const badSig = await page.request.post(hookUrl.pathname, { headers: { "content-type": "application/json", "one-signature": `t=${ts},v1=${"0".repeat(64)}` }, data: body });
  expect(badSig.status()).toBe(401);
  const old = await page.request.post(hookUrl.pathname, { headers: { "one-signature": `t=${ts - 900},v1=${createHmac("sha256", shared).update(`${ts - 900}.${body}`).digest("hex")}` }, data: body });
  expect(old.status()).toBe(401);
  expect((await page.request.post(`/api/public/${slug}/integrations/hooks/${"A".repeat(43)}`, { data: body })).status()).toBe(404);

  // Check A M2: a Marketing email-contacts address carries the list's email permission, chosen once at creation.
  const types = await (await page.request.get(api(page, slug, "files/types?purpose=import"))).json();
  const mk = (Array.isArray(types) ? types : types.types ?? []).find((t: { ref: string }) => t.ref === "marketing.contact");
  if (mk && (mk.importOptions ?? []).some((o: { key: string }) => o.key === "consent_choice")) {
    const choice = mk.importOptions.find((o: { key: string }) => o.key === "consent_choice").options[0].value;
    const noChoice = await page.request.post(api(page, slug, "hooks"), { data: { scheme: "one_hmac", signingSecret: shared, recordRef: "marketing.contact" } });
    expect(noChoice.status(), "required list choice missing").toBe(400);
    const mh = await page.request.post(api(page, slug, "hooks"), { data: { scheme: "one_hmac", signingSecret: shared, recordRef: "marketing.contact", options: { consent_choice: choice } } });
    expect(mh.status(), await mh.text()).toBe(201);
    const mBody = JSON.stringify({ email: "list.e2e@example.com", name: "List Person" });
    const mSig = createHmac("sha256", shared).update(`${ts}.${mBody}`).digest("hex");
    const mRes = await page.request.post(new URL((await mh.json()).url).pathname, { headers: { "content-type": "application/json", "one-signature": `t=${ts},v1=${mSig}` }, data: mBody });
    expect(mRes.status(), await mRes.text()).toBe(200);
    const mOut = await mRes.json();
    expect(mOut.counts.error ?? 0, JSON.stringify(mOut)).toBe(0);
    expect((mOut.counts.created ?? 0) + (mOut.counts.updated ?? 0), JSON.stringify(mOut)).toBe(1);
  } else console.log("marketing.contact not importable on this server (module stubbed): M2 check skipped");

  // a real event fans out: import one contact -> crm.contact.created -> delivery to postman-echo
  const up = await page.request.post(api(page, slug, "files/imports"), { multipart: { recordRef: "crm.contact", file: { name: "one.csv", mimeType: "text/csv", buffer: Buffer.from("Name,Email\nHook Person,hook.e2e@example.com\n") } } });
  const s = await up.json();
  await page.request.post(api(page, slug, `files/imports/${s.id}/run`), { data: { dryRun: false } });
  if (process.env.CRON_SECRET) {
    for (let i = 0; i < 4; i++) await drainJobs(page.request, slug);
    const eps = await (await page.request.get(api(page, slug, "webhooks"))).json();
    const recent = eps[0].recent as { status: string; eventType: string }[];
    expect(recent.some((d) => d.eventType === "crm.contact.created" && d.status === "delivered"), JSON.stringify(recent)).toBe(true);
  }

  expect((await page.request.delete(api(page, slug, `webhooks/${id}`))).status()).toBe(200);
});

test("quickbooks through the test host: sign-in, token exchange, refresh, sync into Operations, disconnect", async ({ page }) => {
  test.skip(isLocal(), "needs a public https host with ONE_INTEGRATIONS_MOCKS=1 (staging)");
  test.setTimeout(420_000);
  const slug = await newWorkspace(page);
  const begin = await page.request.post(api(page, slug, "connect/quickbooks/oauth"), { data: { mock: true } });
  test.skip(begin.status() === 400 && /test host/.test(await begin.text()), "test host off on this server");
  expect(begin.status(), await begin.text()).toBe(200);
  await page.goto((await begin.json()).url);
  await page.waitForURL(/\/integrations\/connections\/[0-9a-f-]{36}/, { timeout: 120_000 });
  const connId = page.url().match(/connections\/([0-9a-f-]{36})/)![1]!;
  // Drain until every stream has finished a run. A fixed count is not enough: each finished stream queues the ones
  // that wait for it (payments after invoices), so the chain grows with the stream list (staging s35: 12 drains ended
  // with the payment job still pending).
  for (const until = Date.now() + 180_000; Date.now() < until; ) {
    const r = await drainJobs(page.request, slug);
    const d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
    if (d.streams.every((s: { enabled: boolean; lastSuccessAt: string | null }) => !s.enabled || s.lastSuccessAt)) break;
    if (r.ran === 0) await page.waitForTimeout(1_000);
  }
  const d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
  console.log("QBO " + JSON.stringify(d.streams.map((s: Record<string, unknown>) => ({ k: s.kind, ok: !!s.lastSuccessAt, c: s.counts, e: s.lastError }))));
  expect(d.status).toBe("connected");
  expect(d.streams.filter((s: { enabled: boolean; lastSuccessAt: string | null }) => s.enabled && !s.lastSuccessAt)).toEqual([]);
  const customers = await (await page.request.get(api(page, slug, "files/export/erp.customer?format=csv"))).text();
  expect(customers.split("\n").length).toBeGreaterThan(2);
  // A run that ends ok does not mean records landed: every stream must have written records.
  // Test host seed: 3 tax codes, 6 non-void invoices (1 tax-exempt line), 3 bills on an inactive account, 3 payments.
  const landed = (k: string) => { const c = d.streams.find((s: { kind: string }) => s.kind === k)?.counts ?? {}; return (c.created ?? 0) + (c.updated ?? 0); };
  expect.soft(landed("tax_rate"), "tax rates").toBe(3);
  expect.soft(landed("invoice"), "invoices").toBe(6);
  expect.soft(landed("bill"), "bills").toBe(3);
  expect.soft(landed("payment"), "payments").toBe(3);
  for (const k of ["account", "customer", "vendor", "product", "tax_rate", "invoice", "bill", "payment"]) {
    expect.soft(d.streams.find((s: { kind: string }) => s.kind === k)?.failed ?? [], `${k} failed rows`).toEqual([]);
  }
  const rates = await (await page.request.get(api(page, slug, "files/export/erp.tax_rate?format=csv"))).text();
  expect.soft(rates).toContain("NYC combined");
  expect.soft(rates).toContain("8.875");
  const disc = await (await page.request.post(api(page, slug, `connections/${connId}/disconnect`), { data: { deleteImported: true } })).json();
  console.log("QBO disconnect " + JSON.stringify(disc));
  expect(disc.removed).toBeGreaterThan(0);
  // Check A B1: nobody edited anything, so nothing may be kept as "changed in One" (posted documents are voided by
  // Operations' rule and say so).
  expect(disc.kept.filter((k: { reason: string }) => /changed in one/i.test(k.reason))).toEqual([]);
  expect(disc.kept.every((k: { reason: string }) => !/_cents|_id\b/.test(k.reason))).toBe(true);
});

for (const prov of [{ id: "xero", name: "Xero", currency: "NZD" }, { id: "wave", name: "Wave", currency: "CAD" }]) {
  test(`${prov.id} through the test host: sign-in, import, currency warning, incremental run, disconnect keeping data`, async ({ page }) => {
    test.skip(isLocal(), "needs a public https host with ONE_INTEGRATIONS_MOCKS=1 (staging)");
    test.setTimeout(420_000);
    const slug = await newWorkspace(page); // workspace currency: USD (core default)
    const begin = await page.request.post(api(page, slug, `connect/${prov.id}/oauth`), { data: { mock: true } });
    test.skip(begin.status() === 400 && /test host/.test(await begin.text()), "test host off on this server");
    expect(begin.status(), await begin.text()).toBe(200);
    await page.goto((await begin.json()).url);
    await page.waitForURL(/\/integrations\/connections\/[0-9a-f-]{36}/, { timeout: 120_000 });
    const connId = page.url().match(/connections\/([0-9a-f-]{36})/)![1]!;
    // Currency warning on the first page after connecting, in plain words.
    await expect(page.getByText(`${prov.name} uses ${prov.currency}, this workspace uses USD`)).toBeVisible();
    // What the warning asks for: an exchange rate in Operations (dated before the seed documents).
    const fx = await page.request.post(`/api/w/${slug}/erp/ops/fx.save`, { data: { currency: prov.currency, date: "2020-01-01", rate: "0.6" } });
    expect(fx.status(), await fx.text()).toBeLessThan(300);
    if (prov.id === "wave") {
      // Wave shares no payments: paid invoices are marked paid into an account the user names (What syncs > Invoices).
      const d0 = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
      const inv = d0.streams.find((s: { kind: string }) => s.kind === "invoice");
      const set = await page.request.patch(api(page, slug, `connections/${connId}/streams/${inv.id}`), { data: { options: { ...inv.options, paid_into: "1000" } } });
      expect(set.status(), await set.text()).toBeLessThan(300);
    }
    for (const until = Date.now() + 180_000; Date.now() < until; ) {
      const r = await drainJobs(page.request, slug);
      const d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
      if (d.streams.every((s: { enabled: boolean; lastSuccessAt: string | null }) => !s.enabled || s.lastSuccessAt)) break;
      if (r.ran === 0) await page.waitForTimeout(1_000);
    }
    let d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
    console.log(`${prov.id} ` + JSON.stringify(d.streams.map((s: Record<string, unknown>) => ({ k: s.kind, ok: !!s.lastSuccessAt, c: s.counts, e: s.lastError }))));
    expect(d.status).toBe("connected");
    expect(d.sandbox).toBe(true);
    expect(d.currencyMismatch).toEqual({ theirs: prov.currency, ours: "USD" });
    expect(d.streams.filter((s: { enabled: boolean; lastSuccessAt: string | null }) => s.enabled && !s.lastSuccessAt)).toEqual([]);
    const landed = (k: string) => { const c = d.streams.find((s: { kind: string }) => s.kind === k)?.counts ?? {}; return (c.created ?? 0) + (c.updated ?? 0); };
    expect.soft(landed("customer"), "customers").toBeGreaterThan(0);
    expect.soft(landed("invoice"), "invoices").toBeGreaterThan(0);
    for (const s of d.streams) expect.soft(s.failed ?? [], `${s.kind} failed rows`).toEqual([]);
    // Conflict review, when the first import has differences. Since ERP's takeover rule, Wave and
    // QuickBooks first imports have none; Xero's name-matched accounts still differ on code.
    const conflicts = await (await page.request.get(api(page, slug, `conflicts?connection=${connId}`))).json();
    const list = Array.isArray(conflicts) ? conflicts : conflicts.conflicts ?? [];
    console.log(`${prov.id} conflicts ${list.length}`);
    if (list.length) {
      await page.goto(`/w/${slug}/integrations/review?connection=${connId}`);
      await expect(page.locator("h1").first()).toBeVisible();
      const res = await page.request.post(api(page, slug, `conflicts/${list[0].id}`), { data: { choice: "take_incoming" } });
      expect(res.status(), await res.text()).toBeLessThan(300);
      const left = await (await page.request.get(api(page, slug, `conflicts?connection=${connId}`))).json();
      expect((Array.isArray(left) ? left : left.conflicts ?? []).length).toBe(list.length - 1);
    }
    // Incremental: run again; nothing new at the source -> nothing created, no errors.
    const runs0 = d.runs.length;
    expect((await page.request.post(api(page, slug, `connections/${connId}/sync`), { data: {} })).status()).toBeLessThan(300);
    // Wait for the runs, not for an empty drain: staging's own worker may take the jobs first (11:07Z run on 37).
    for (const until = Date.now() + 120_000; Date.now() < until; ) {
      const r = await drainJobs(page.request, slug);
      d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
      if (d.runs.length > runs0 && d.streams.every((s: { status: string }) => s.status !== "running") && d.runs.every((x: { finishedAt: string | null }) => x.finishedAt)) break;
      if (r.ran === 0) await page.waitForTimeout(1_000);
    }
    expect(d.runs.length).toBeGreaterThan(runs0);
    expect(d.streams.filter((s: { lastError: string | null }) => s.lastError)).toEqual([]);
    const before = (await (await page.request.get(api(page, slug, "files/export/erp.customer?format=csv"))).text()).split("\n").length;
    const disc = await (await page.request.post(api(page, slug, `connections/${connId}/disconnect`), { data: { deleteImported: false } })).json();
    expect(disc.removed ?? 0).toBe(0);
    const after = (await (await page.request.get(api(page, slug, "files/export/erp.customer?format=csv"))).text()).split("\n").length;
    expect(after).toBe(before);
    // Check A M3: connect the same account again -> earlier links are taken over, no duplicates, nothing fails.
    const again = await page.request.post(api(page, slug, `connect/${prov.id}/oauth`), { data: { mock: true } });
    expect(again.status(), await again.text()).toBe(200);
    await page.goto((await again.json()).url);
    await page.waitForURL(/\/integrations\/connections\/[0-9a-f-]{36}/, { timeout: 120_000 });
    const conn2 = page.url().match(/connections\/([0-9a-f-]{36})/)![1]!;
    for (const until = Date.now() + 180_000; Date.now() < until; ) {
      const r = await drainJobs(page.request, slug);
      const d2 = await (await page.request.get(api(page, slug, `connections/${conn2}`))).json();
      if (d2.streams.every((s: { enabled: boolean; lastSuccessAt: string | null }) => !s.enabled || s.lastSuccessAt)) break;
      if (r.ran === 0) await page.waitForTimeout(1_000);
    }
    const d2 = await (await page.request.get(api(page, slug, `connections/${conn2}`))).json();
    const again2 = (await (await page.request.get(api(page, slug, "files/export/erp.customer?format=csv"))).text()).split("\n").length;
    expect(again2, "no duplicate customers after reconnect").toBe(before);
    for (const s of d2.streams) expect.soft(s.failed ?? [], `${s.kind} failed rows after reconnect`).toEqual([]);
  });
}

test("google through the test host: visible test-host choice, contacts land, conflict, incremental, disconnect removes them", async ({ page }) => {
  test.skip(isLocal(), "needs a public https host with ONE_INTEGRATIONS_MOCKS=1 (staging)");
  test.setTimeout(480_000);
  const slug = await newWorkspace(page);
  // A contact already in One with the same email as a Google contact (test host seed "Ben Sample") but another first
  // name: the first import matches by email and must hold the different name for review instead of overwriting it.
  const pre = await page.request.post(api(page, slug, "files/imports"), { multipart: { recordRef: "crm.contact", file: { name: "pre.csv", mimeType: "text/csv", buffer: Buffer.from("First name,Last name,E-mail,Phone\nBenjamin,Sample,ben@example.test,\nAdaline,Example,ada@example.test,+1 416 555 0199\n") } } });
  expect(pre.status(), await pre.text()).toBe(201);
  const preRun = await page.request.post(api(page, slug, `files/imports/${(await pre.json()).id}/run`), { data: { dryRun: false } });
  expect(preRun.status(), await preRun.text()).toBe(200);
  expect((await preRun.json()).counts.created).toBe(2);
  await page.goto(`/w/${slug}/integrations/connect/google`);
  const btn = page.getByRole("button", { name: "Use the test host" });
  test.skip((await btn.count()) === 0, "test host off on this server");
  await btn.click();
  await page.waitForURL(/\/integrations\/connections\/[0-9a-f-]{36}/, { timeout: 120_000 });
  const connId = page.url().match(/connections\/([0-9a-f-]{36})/)![1]!;
  for (const until = Date.now() + 180_000; Date.now() < until; ) {
    const r = await drainJobs(page.request, slug);
    const d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
    if (d.streams.every((s: { enabled: boolean; lastSuccessAt: string | null }) => !s.enabled || s.lastSuccessAt)) break;
    if (r.ran === 0) await page.waitForTimeout(1_000);
  }
  let d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
  console.log("google " + JSON.stringify(d.streams.map((s: Record<string, unknown>) => ({ k: s.kind, ok: !!s.lastSuccessAt, c: s.counts, e: s.lastError }))));
  expect(d.status).toBe("connected");
  const contacts = d.streams.find((s: { kind: string }) => s.kind === "contact");
  expect((contacts.counts.created ?? 0) + (contacts.counts.updated ?? 0)).toBeGreaterThan(0);
  for (const s of d.streams) expect.soft(s.failed ?? [], `${s.kind} failed rows`).toEqual([]);
  // Conflict review: Ben's first name differs (One "Benjamin", Google "Ben").
  const cj = await (await page.request.get(api(page, slug, `conflicts?connection=${connId}`))).json();
  const clist: { id: string; field: string; incoming_value?: unknown; incomingValue?: unknown }[] = Array.isArray(cj) ? cj : cj.conflicts ?? [];
  console.log("google conflicts " + JSON.stringify(clist.map((c) => c.field)));
  // Check A3 N3 (hard since build 39, crm first-import rule live): Ben's first name, Ada's first name and Ada's own
  // phone are held for review; nothing of the person's is overwritten.
  expect(clist.filter((c) => c.field === "first_name").length, "Ben's and Ada's different first names held").toBe(2);
  expect(clist.filter((c) => c.field === "phone").length, "Ada's own phone held, not replaced").toBe(1);
  {
    await page.goto(`/w/${slug}/integrations/review?connection=${connId}`);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page.getByText("Benjamin").first()).toBeVisible();
    await expect(page.getByText("Adaline").first()).toBeVisible();
    const rc = await page.request.post(api(page, slug, `conflicts/${clist[0]!.id}`), { data: { choice: "take_incoming" } });
    expect(rc.status(), await rc.text()).toBeLessThan(300);
    const cleft = await (await page.request.get(api(page, slug, `conflicts?connection=${connId}`))).json();
    expect((Array.isArray(cleft) ? cleft : cleft.conflicts ?? []).length).toBe(clist.length - 1);
  }
  // Calendar + Gmail -> meetings and emails on contacts (crm.activity). Test host: "Synthetic meeting 2" (past, Meet
  // link) and "Project review with Ada" (upcoming, typed place + Meet link, A4 n21) have Ada as a guest and "Synthetic
  // thread 0" is from Ada; every other meeting/email has no contact in One, so it is skipped for good.
  for (const k of ["event", "message"]) {
    const s = d.streams.find((x: { kind: string }) => x.kind === k);
    expect(s?.recordRef, `${k} stream lands in crm.activity`).toBe("crm.activity");
    expect(s.counts.created ?? 0, `${k}: Ada's land`).toBe(k === "event" ? 2 : 1);
    expect(s.retrying ?? [], `${k}: no-contact rows are not retried`).toEqual([]);
  }
  const syncAt = new Date(Date.now() - 1_000).toISOString();
  expect((await page.request.post(api(page, slug, `connections/${connId}/sync`), { data: {} })).status()).toBeLessThan(300);
  // Wait for every list's own run to finish after Sync now (staging 39: one empty drain is not "done"; the event run
  // finished a moment after the message run).
  for (const until = Date.now() + 120_000; Date.now() < until; ) {
    const r = await drainJobs(page.request, slug);
    d = await (await page.request.get(api(page, slug, `connections/${connId}`))).json();
    if (d.streams.every((s: { enabled: boolean; lastSuccessAt: string | null; status: string }) => !s.enabled || (s.lastSuccessAt && s.lastSuccessAt >= syncAt && s.status !== "running"))) break;
    if (r.ran === 0) await page.waitForTimeout(1_000);
  }
  expect(d.streams.filter((s: { lastError: string | null }) => s.lastError)).toEqual([]);
  for (const k of ["event", "message"]) expect(d.streams.find((x: { kind: string }) => x.kind === k).counts.created ?? 0, `${k}: incremental adds nothing new`).toBe(0);
  const disc = await (await page.request.post(api(page, slug, `connections/${connId}/disconnect`), { data: { deleteImported: true } })).json();
  console.log("google disconnect " + JSON.stringify(disc));
  expect(disc.removed).toBeGreaterThan(0);
  expect(disc.kept.filter((k: { reason: string }) => /changed in one/i.test(k.reason))).toEqual([]);
  // staging 39: the meeting and email were "left in place" (CRM cannot list crm.activity); from 40 CRM removes them.
  expect(disc.kept.filter((k: { reason: string }) => /could not remove/i.test(k.reason)), "meetings and emails are removed too").toEqual([]);
});

test("screens: catalogue, connect, import, developers render; no horizontal scroll on phone", async ({ page }) => {
  test.setTimeout(240_000);
  const slug = await newWorkspace(page);
  const shots: [string, string][] = [["catalogue", ""], ["connect-stripe", "connect/stripe"], ["connect-quickbooks", "connect/quickbooks"], ["connect-xero", "connect/xero"], ["import", "import"], ["developers", "developers"], ["review", "review"]];
  for (const vp of [{ w: 1440, h: 900 }, { w: 768, h: 1024 }, { w: 390, h: 844 }]) {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    for (const [name, p] of shots) {
      await page.goto(`/w/${slug}/integrations${p ? "/" + p : ""}`);
      await expect(page.locator("h1").first()).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${name} @${vp.w}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: `${EVIDENCE}/${name}-${vp.w}.png`, fullPage: true });
      // The shell scrolls an inner panel, so fullPage shows one screen: also capture the middle and the bottom.
      for (const [pos, frac] of [["mid", 0.5], ["bottom", 1]] as const) {
        const moved = await page.evaluate((f) => {
          const els = [document.scrollingElement, ...document.querySelectorAll("main, main *, [data-scroll], body *")].filter(Boolean) as Element[];
          const el = els.find((e) => e.scrollHeight - e.clientHeight > 40 && /auto|scroll/.test(getComputedStyle(e).overflowY)) ?? document.scrollingElement;
          if (!el || el.scrollHeight - el.clientHeight <= 40) return false;
          el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
          return true;
        }, frac);
        if (moved) await page.screenshot({ path: `${EVIDENCE}/${name}-${vp.w}-${pos}.png` });
      }
    }
  }
  // Phone tap targets in this area (design review): Advanced disclosure and the open guide's Copy button.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/w/${slug}/integrations/connect/quickbooks`);
  const adv = await page.getByRole("button", { name: /Advanced: connect with your own/ }).boundingBox();
  expect(adv?.height ?? 0).toBeGreaterThanOrEqual(44);
  await page.goto(`/w/${slug}/integrations/developers`);
  await page.locator("summary#dev-sig").click();
  const copy = await page.getByRole("button", { name: /^Copy$/ }).first().boundingBox();
  expect(copy?.height ?? 0).toBeGreaterThanOrEqual(44);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Check A M5: Webhooks / Zapier and Make go to Developers, never to "coming soon".
  await page.goto(`/w/${slug}/integrations/connect/webhooks`);
  await expect(page).toHaveURL(/\/integrations\/developers$/);
  await page.goto(`/w/${slug}/integrations`);
  await page.getByLabel("Search integrations").fill("invoices");
  await expect(page.getByRole("heading", { name: "QuickBooks Online" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Twilio" })).toHaveCount(0);
});

// Owner 2026-11-29: the Telegram bot is a normal card here (Settings > Integrations redirects here). Core keeps the
// token (contract 1.3.8). No real bot token is ever used: the invalid token is refused by core before any network call.
test("telegram: card connects here, core refuses a bad token, a member sees the read-only line", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const slug = await newWorkspace(page);
  await page.goto(`/w/${slug}/integrations`);
  await page.getByLabel("Search integrations").fill("telegram");
  const card = page.locator("li").filter({ has: page.getByRole("heading", { name: "Telegram" }) });
  await expect(card.getByText("Built in")).toHaveCount(0);
  await card.getByRole("link", { name: "Connect" }).click();
  await expect(page).toHaveURL(/\/integrations\/connect\/telegram$/);
  await expect(page.getByRole("heading", { level: 1, name: "Telegram" })).toBeVisible();
  await expect(page.getByTestId("telegram-status")).toHaveText("No bot yet.");
  await expect(page.getByText("Not connected", { exact: true })).toBeVisible();
  const field = page.getByLabel("Bot token");
  await expect(field).toHaveAttribute("type", "password");
  await field.fill("not-a-token");
  await page.getByRole("button", { name: "Connect bot" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "doesn't look like a bot token" })).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(page.getByTestId("telegram-status")).toHaveText("No bot yet.");
  await expect(page.getByRole("button", { name: "Disconnect" })).toHaveCount(0);
  // API: same refusal; status unchanged; agents/people without the settings permission never reach core's save.
  const bad = await page.request.post(api(page, slug, "telegram"), { data: { token: "nope" } });
  expect(bad.status()).toBe(400);
  expect((await page.request.get(api(page, slug, "telegram")).then((r) => r.json())).connected).toBe(false);
  await page.screenshot({ path: `${EVIDENCE}/telegram-owner-1440.png`, fullPage: true });

  // A member (no core.settings.manage): read-only line, no form, and the API refuses.
  await page.goto(`/w/${slug}/settings/members`);
  const run = Math.random().toString(36).slice(2, 8);
  await page.getByLabel("Email").fill(`meg-${run}@example.com`);
  await page.getByLabel("Role", { exact: true }).selectOption("member");
  await page.getByRole("button", { name: "Send invite" }).click();
  const link = (await page.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const m = await (await browser.newContext()).newPage();
  await m.goto(new URL(link).pathname);
  await m.getByRole("link", { name: "Create an account to join" }).click();
  await m.getByLabel("Your name").fill("Meg Member");
  await m.getByLabel("Password").fill(`pw-${run}-meg`);
  await m.getByRole("button", { name: "Create account" }).click();
  await m.getByRole("button", { name: "Accept and join" }).click();
  await m.waitForURL(`**/w/${slug}`, { timeout: 120_000 });
  await m.goto(`/w/${slug}/integrations`);
  await m.getByLabel("Search integrations").fill("telegram");
  const mcard = m.locator("li").filter({ has: m.getByRole("heading", { name: "Telegram" }) });
  await expect(mcard.getByText("Ask an admin to connect")).toBeVisible();
  await expect(mcard.getByRole("link", { name: "Connect" })).toHaveCount(0);
  await m.goto(`/w/${slug}/integrations/connect/telegram`);
  await expect(m.getByText("Only people who can change settings can connect a bot.")).toBeVisible();
  await expect(m.getByLabel("Bot token")).toHaveCount(0);
  for (const scheme of ["light", "dark"] as const) {
    await m.emulateMedia({ colorScheme: scheme });
    for (const [w, h] of [[1440, 900], [390, 844]] as const) {
      await m.setViewportSize({ width: w, height: h });
      await m.waitForTimeout(200);
      expect(await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `telegram read-only @${w}`).toBeLessThanOrEqual(1);
      await m.screenshot({ path: `${EVIDENCE}/telegram-readonly-${w}-${scheme}.png`, fullPage: true });
    }
  }
  const denied = await m.request.post(api(m, slug, "telegram"), { data: { token: "123456:abcdefghijklmnopqrstuvwxyz" } });
  expect(denied.status()).toBe(403);
  await m.context().close();
});
