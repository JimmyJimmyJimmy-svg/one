/**
 * Won deal -> draft invoice addressed to someone who can receive it, payment page shows the
 * invoice number, and the review screen for won deals that arrived while Operations was off.
 */
import { test, expect, type APIRequestContext } from "@playwright/test";
import postgres from "postgres";
import { drainJobs, signUpWithWorkspace, uid } from "../../../tests/helpers";
// @ts-expect-error plain .mjs helper shared with the migration runner
import { loadEnv, migrationUrl } from "../../../scripts/env.mjs";

const T = { timeout: 60_000 };

async function call<T = any>(r: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const res = await r.fetch(path, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${path}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}

test("won deal with a contact and no company -> invoice to the contact, emailable; payment page shows the number", async ({ page }) => {
  test.setTimeout(240_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "erp"] });
  const r = page.request;
  const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
  const erp = (p: string) => `/api/w/${slug}/erp/${p}`;
  const id = uid();
  const email = `carla-${id}@example.com`;

  const ct = await call(r, "POST", crm("contacts"), { firstName: "Carla", lastName: `Buyer${id}`, email });
  const deal = await call(r, "POST", crm("deals"), { title: `Big Sale ${id}`, amount: "1,250", primaryContactId: ct.id });
  const board = await call(r, "GET", crm("board"));
  await call(r, "POST", crm(`deals/${deal.id}/move`), { stageId: board.stages.find((s: { kind: string }) => s.kind === "won").id });

  const findInv = async (q: string) => {
    for (let i = 0; i < 20; i++) {
      await drainJobs(r, slug);
      const found = ((await call(r, "GET", erp(`invoices?q=${encodeURIComponent(q)}`))).invoices ?? [])[0];
      if (found) return found;
      await new Promise((res) => setTimeout(res, 1000));
    }
    return null;
  };
  const inv = await findInv(`Buyer${id}`);
  expect(inv, "a draft invoice named after the deal's contact").toBeTruthy();
  expect(inv.customerName).toBe(`Carla Buyer${id}`);

  const det = await call(r, "GET", erp(`invoices/${inv.id}`));
  const cust = await call(r, "GET", erp(`customers/${det.invoice.partyId}`));
  expect(cust.customer.email, "customer carries the contact's email").toBe(email);

  await call(r, "POST", erp("ops/invoice.issue"), { id: inv.id });
  const sent = await call(r, "POST", erp("ops/invoice.send"), { id: inv.id });
  expect(JSON.stringify(sent)).toContain(email);

  // Deal with a company AND a contact: billed to the company, emailed to the contact.
  const co = await call(r, "POST", crm("companies"), { name: `Globex ${id}` });
  const pat = `pat-${id}@example.com`;
  const ct2 = await call(r, "POST", crm("contacts"), { firstName: "Pat", lastName: `Lee${id}`, email: pat, companyId: co.id });
  const deal2 = await call(r, "POST", crm("deals"), { title: `Rollout ${id}`, amount: "800", companyId: co.id, primaryContactId: ct2.id });
  await call(r, "POST", crm(`deals/${deal2.id}/move`), { stageId: board.stages.find((s: { kind: string }) => s.kind === "won").id });
  const inv2 = await findInv(`Globex ${id}`);
  expect(inv2, "a draft invoice named after the company").toBeTruthy();
  expect(inv2.customerName).toBe(`Globex ${id}`);
  const cust2 = await call(r, "GET", erp(`customers/${(await call(r, "GET", erp(`invoices/${inv2.id}`))).invoice.partyId}`));
  expect(cust2.customer.email, "company customer gets the deal contact's email").toBe(pat);

  // Payment page: the payer sees the invoice number, never an internal id.
  const issued = (await call(r, "GET", erp(`invoices/${inv.id}`))).invoice;
  expect(issued.payUrl, "test payments adapter gives every issued invoice a link").toBeTruthy();
  const u = new URL(issued.payUrl);
  await page.goto(u.pathname + u.search);
  await expect(page.getByText(`Reference ${issued.number}`)).toBeVisible(T);
  expect(await page.locator("body").innerText(), "no internal id in what the payer sees").not.toContain(inv.id);
});

test("won deals that arrived while Operations was off: notice, review, create one, dismiss the rest", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  loadEnv(process.cwd());
  const sql = postgres(migrationUrl(), { max: 1 });
  try {
    const [ws] = await sql`select id from one.workspaces where slug = ${slug}`;
    const id = uid();
    // What the consumer stores for a replayed crm.deal.won (core v1.1 replay is exercised by the integration suite).
    for (const [n, title, cents] of [[1, `Held A ${id}`, 50000], [2, `Held B ${id}`, 12000], [3, `Held C ${id}`, 9900]] as const)
      await sql`insert into one_erp.held_items (workspace_id, kind, source_event_id, payload)
        values (${ws!.id}, 'deal_won', ${`e2e-${id}-${n}`}, ${sql.json({ dealId: crypto.randomUUID(), title, companyId: null, primaryContactId: null, amountCents: cents, currency: "USD", ownerId: null })})`;

    await page.goto(`/w/${slug}/erp/invoices`);
    const notice = page.getByRole("status").filter({ hasText: "3 won deals arrived while Operations was off" });
    await expect(notice).toBeVisible(T);
    await notice.getByRole("link", { name: "Review" }).click();
    await expect(page.getByRole("heading", { name: "Arrived while Operations was off" })).toBeVisible(T);
    await expect(page.getByRole("cell", { name: `Held A ${id}` })).toBeVisible();

    const rowA = page.getByRole("row").filter({ hasText: `Held A ${id}` });
    await rowA.getByRole("button", { name: "Create draft invoice" }).click();
    await expect(page.getByRole("heading", { name: "Draft invoice" })).toBeVisible(T);
    await expect(page.getByText("$500.00").first()).toBeVisible();

    await page.goto(`/w/${slug}/erp/invoices/held`);
    await expect(page.getByRole("cell", { name: `Held B ${id}` })).toBeVisible(T);
    await expect(page.getByRole("cell", { name: `Held A ${id}` })).toHaveCount(0);
    await page.getByRole("button", { name: "Dismiss all" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Dismiss all" }).click();
    await expect(page.getByRole("heading", { name: "Invoices", level: 1 })).toBeVisible(T); // back to Invoices, notice gone
    await expect(page.getByText("arrived while Operations was off")).toHaveCount(0);
    await page.goto(`/w/${slug}/erp/invoices/held`);
    await expect(page.getByText("Nothing to review")).toBeVisible(T);

    const rows = await sql`select resolution, count(*)::int as c from one_erp.held_items where workspace_id = ${ws!.id} group by resolution order by resolution`;
    expect(rows.map((x) => `${x.resolution}:${x.c}`)).toEqual(["dismissed:2", "invoiced:1"]);
    const invs = await sql`select count(*)::int as c from one_erp.invoices where workspace_id = ${ws!.id} and source_event_id like ${`e2e-${id}-%`}`;
    expect(invs[0]!.c, "exactly one invoice, from the item a person chose").toBe(1);
  } finally {
    await sql.end();
  }
});
