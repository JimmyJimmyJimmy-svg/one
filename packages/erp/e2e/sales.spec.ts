import { test, expect, type Page } from "@playwright/test";
import { drainJobs, outboxFor, signUpWithWorkspace, uid } from "../../../tests/helpers";

const T = { timeout: 60_000 };

async function confirmIn(page: Page, label: string) {
  await page.getByRole("button", { name: label, exact: true }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: label, exact: true }).click();
}

test("sales: customer -> invoice -> issue -> public link -> paid; credit note; agent API", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const custEmail = `cust-${uid()}@example.com`;

  // customer
  await page.goto(`/w/${slug}/erp/invoices/customers/new`);
  await page.getByLabel("Name").fill("Acme Print Co");
  await page.getByLabel("Email").fill(custEmail);
  await page.getByRole("button", { name: "Add customer" }).click();
  await expect(page.getByRole("heading", { name: "Acme Print Co" })).toBeVisible(T);

  // invoice with 2 lines
  await page.getByRole("link", { name: "New invoice" }).click();
  await expect(page.getByRole("heading", { name: "New invoice" })).toBeVisible(T);
  await expect(page.getByLabel("Customer", { exact: true })).not.toHaveValue("");
  // free workspace: core's one AI wording + a working path to ask (checker 9 MAJOR 5)
  const aiNote = page.locator("[data-ai-coming]");
  await expect(aiNote).toContainText("Drafting an invoice from a short description is an AI feature, coming to paid plans.");
  await expect(aiNote.getByRole("link", { name: "Ask to be notified" })).toHaveAttribute("href", `/w/${slug}/settings/ai`);
  await expect(page.getByText("part of the paid plan")).toHaveCount(0);
  await page.getByLabel("Line 1 description").fill("Logo design");
  await page.getByLabel("Line 1 quantity").fill("2");
  await page.getByLabel("Line 1 price").fill("150.00");
  await page.getByRole("button", { name: "Add line" }).click();
  await page.getByLabel("Line 2 description").fill("Business cards");
  await page.getByLabel("Line 2 price").fill("45.50");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("heading", { name: "Draft invoice" })).toBeVisible(T);
  await expect(page.getByText("$345.50").first()).toBeVisible();
  const invoiceUrl = page.url();
  const invoiceId = invoiceUrl.split("/").pop()!;

  // issue
  await confirmIn(page, "Issue invoice");
  await expect(page.getByRole("heading", { name: "Invoice INV-0001" })).toBeVisible(T);
  await expect(page.getByText("Awaiting payment").first()).toBeVisible();

  // public link, signed out
  const link = await page.getByTestId("customer-link").getAttribute("href");
  expect(link).toBeTruthy();
  const anon = await browser.newContext({ extraHTTPHeaders: process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {} }); // raw browser contexts skip the config headers; staging needs the bypass
  const pub = await anon.newPage();
  await pub.goto(new URL(new URL(link!).pathname + new URL(link!).search, page.url()).toString()); // public links carry ONE_APP_URL; test against the server under test
  await expect(pub.getByRole("heading", { name: "Invoice INV-0001" })).toBeVisible(T);
  await expect(pub.getByText("Awaiting payment")).toBeVisible();
  // Pay button when online payments are set up; otherwise manual payment instructions
  await expect(pub.getByRole("link", { name: /Pay \$345\.50/ }).or(pub.getByText(/quote INV-0001 as the reference/))).toBeVisible();
  const pdfHref = await pub.getByRole("link", { name: "Download PDF" }).getAttribute("href");
  const pdf = await pub.request.get(new URL(pdfHref!, pub.url()).pathname);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  const bad = await anon.newPage();
  await bad.goto(new URL(new URL(link!).pathname.replace(/[^/]{6}$/, "xxxxxx"), page.url()).toString());
  await expect(bad.getByText(/not valid/)).toBeVisible(T);
  await anon.close();

  // the member sees it was viewed; send by email
  await page.reload();
  await expect(page.getByText(/^Viewed /).first()).toBeVisible(T);
  await page.getByRole("button", { name: "Send to customer" }).click();
  await expect(page.getByText(`Sending to ${custEmail}`).first()).toBeVisible(T);
  await drainJobs(page.request, slug); // scoped: an unscoped drain also runs every other workspace's backlog (staging timed out at 30 s after the outage)
  await expect.poll(async () => (await outboxFor(page.request, custEmail)).map((m) => m.subject).join("|"), T).toContain("Invoice INV-0001");

  // record full payment
  await page.getByRole("button", { name: "Record payment" }).click(); // header button opens the payment form
  await page.getByRole("dialog").getByRole("button", { name: "Record payment" }).click();
  await expect(page.getByText("Payment recorded. The invoice is paid.").first()).toBeVisible(T);
  await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible(T);
  const read = await page.request.get(`/api/w/${slug}/erp/invoices/${invoiceId}`);
  expect(read.ok()).toBeTruthy();
  expect((await read.json()).invoice.status).toBe("paid");

  // credit note from the invoice
  await page.getByRole("button", { name: "Create credit note" }).click();
  await expect(page.getByRole("heading", { name: "Edit draft credit note" })).toBeVisible(T);
  await page.getByLabel("Line 2 description").fill("Business cards (misprint)");
  await page.getByRole("button", { name: "Remove line 1" }).click();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("heading", { name: "Draft credit note" })).toBeVisible(T);
  await confirmIn(page, "Issue credit note");
  await expect(page.getByRole("heading", { name: "Credit note CN-0001" })).toBeVisible(T);
  await expect(page.getByText("Open credit").first()).toBeVisible();

  // list: status tabs
  await page.goto(`/w/${slug}/erp/invoices?status=paid`);
  await expect(page.getByRole("link", { name: "INV-0001" }).first()).toBeVisible(T);
  await page.goto(`/w/${slug}/erp/invoices?status=credit`);
  await expect(page.getByRole("link", { name: "CN-0001" }).first()).toBeVisible(T);

  // agent API: create, issue, pay (amountCents), read back
  const api = (op: string, data: unknown) => page.request.post(`/api/w/${slug}/erp/ops/${op}`, { data });
  const created = await api("invoice.save", { customerName: "API Customer Ltd", customerEmail: `api-${uid()}@example.com`, lines: [{ description: "Consulting", quantity: 3, unitPrice: 10000 }] });
  expect(created.status(), await created.text()).toBe(200);
  const apiId = (await created.json()).id as string;
  const issued = await api("invoice.issue", { id: apiId });
  expect(issued.status(), await issued.text()).toBe(200);
  expect((await issued.json()).data.number).toBe("INV-0002");
  const over = await api("invoice.recordPayment", { id: apiId, amountCents: 999999 });
  expect(over.status()).toBe(400);
  const part = await api("invoice.recordPayment", { id: apiId, amountCents: 10000 });
  expect(part.status(), await part.text()).toBe(200);
  expect((await part.json()).data.invoice.status).toBe("partially_paid");
  const rest = await api("invoice.recordPayment", { id: apiId });
  expect((await rest.json()).data.invoice.status).toBe("paid");
  const list = await page.request.get(`/api/w/${slug}/erp/invoices?status=paid`);
  expect((await list.json()).invoices.map((i: { id: string }) => i.id)).toContain(apiId);
  const summary = await page.request.get(`/api/w/${slug}/erp/invoices/summary`);
  expect((await summary.json()).outstandingCents).toBe(0);
});

test("sales @mobile: invoice list usable at 390 px, nav reachable", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const r = await page.request.post(`/api/w/${slug}/erp/ops/invoice.save`, { data: { customerName: "Mobile Customer", lines: [{ description: "Flyers", quantity: 100, unitPrice: 35 }] } });
  expect(r.status(), await r.text()).toBe(200);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/w/${slug}/erp/invoices`);
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible(T);
  await expect(page.getByText("Mobile Customer").filter({ visible: true }).first()).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByRole("link", { name: "New invoice" })).toBeVisible();
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("link", { name: "Invoices" }).first()).toBeVisible();
});

test("sales: payer pays online, back on the invoice page it shows paid without a reload", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  await page.goto(`/w/${slug}/erp/invoices/customers/new`);
  await page.getByLabel("Name").fill("Payer Test Ltd");
  await page.getByLabel("Email").fill(`payer-${uid()}@example.com`);
  await page.getByRole("button", { name: "Add customer" }).click();
  await expect(page.getByRole("heading", { name: "Payer Test Ltd" })).toBeVisible(T);
  await page.getByRole("link", { name: "New invoice" }).click();
  await expect(page.getByLabel("Customer", { exact: true })).not.toHaveValue("");
  await page.getByLabel("Line 1 description").fill("Consulting");
  await page.getByLabel("Line 1 price").fill("1250.00");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("heading", { name: "Draft invoice" })).toBeVisible(T);
  await confirmIn(page, "Issue invoice");
  await expect(page.getByRole("heading", { name: "Invoice INV-0001" })).toBeVisible(T);
  const link = await page.getByTestId("customer-link").getAttribute("href");

  const anon = await browser.newContext({ extraHTTPHeaders: process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {} });
  const pub = await anon.newPage();
  await pub.goto(new URL(new URL(link!).pathname + new URL(link!).search, page.url()).toString());
  const pay = pub.getByRole("link", { name: /Pay \$1,250\.00/ });
  await expect(pay.or(pub.getByText(/as the reference/))).toBeVisible(T);
  test.skip(!(await pay.isVisible()), "online payments are not set up on this server");
  const payHref = new URL((await pay.getAttribute("href"))!);
  await pub.goto(new URL(payHref.pathname, pub.url()).toString()); // the link carries ONE_APP_URL; stay on the server under test
  await pub.getByRole("button", { name: "Pay now (test)" }).click();
  await expect(pub.getByText("Paid", { exact: true }).first()).toBeVisible(T);
  await pub.goBack();
  await drainJobs(page.request, slug); // the cron's job, in case the in-process kick has not run yet
  // no reload: the page refreshes itself while the invoice is awaiting payment
  await expect(pub.getByText("Paid", { exact: true }).or(pub.getByText("Payment received", { exact: true })).first()).toBeVisible({ timeout: 30_000 });
  await expect(pub.getByRole("link", { name: /^Pay / })).toHaveCount(0);
  await anon.close();
});
