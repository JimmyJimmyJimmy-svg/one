/**
 * Security: when core refuses workspace email (unverified owner, daily
 * or hourly cap), a broadcast pauses with everyone left still queued and a sequence defers its due emails, after ONE
 * refused call; the sender gets one notice saying why; nothing retries every tick. The refusal is produced for real
 * by core: the workspace's daily bucket in one.rate_limits is filled first (the cap core enforces in every environment).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import postgres from "postgres";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";
// @ts-expect-error plain .mjs helper shared with the migration runner
import { loadEnv, migrationUrl } from "../../../scripts/env.mjs";

test.describe.configure({ mode: "serial", timeout: 300_000 });

let page: Page;
let slug = "";
let wsId = "";
let sql: ReturnType<typeof postgres>;
const id = uid();
const A = `ana-${id}@example.com`, B = `bo-${id}@example.com`, C = `cy-${id}@example.com`;
const api = (p: string) => `/api/w/${slug}/marketing/email/${p}`;

async function drain(r: APIRequestContext) {
  const res = await r.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!res.ok()) throw new Error(`drain failed: ${res.status()} ${await res.text()}`);
}
async function call<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown): Promise<T> {
  const res = await r.fetch(api(p), { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const notices = async (r: APIRequestContext, title: string) =>
  ((await (await r.get(`/api/core/notifications/${slug}`)).json()).items as any[]).filter((n) => n.title === title);
/** Units counted in the workspace's daily bucket today (core counts refused calls too). */
const used = async () => (await sql<{ count: number }[]>`select count from one.rate_limits where key = ${`email:${wsId}`}
  and window_start = to_timestamp(floor(extract(epoch from now()) / 86400) * 86400)`)[0]?.count ?? 0;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  slug = (await signUpWithWorkspace(page, { apps: ["marketing"] })).slug;
  loadEnv(process.cwd());
  sql = postgres(migrationUrl(), { max: 1 });
  wsId = (await sql<{ id: string }[]>`select id from one.workspaces where slug = ${slug}`)[0]!.id;
  const r = page.request;
  await call(r, "PATCH", "settings", { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  for (const e of [A, B, C]) await call(r, "POST", "contacts", { email: e, name: "Pat", consent: "express" });
  // The workspace has used today's allowance (500 emails, the default daily limit).
  await sql`insert into one.rate_limits (key, window_start, count) values (${`email:${wsId}`}, to_timestamp(floor(extract(epoch from now()) / 86400) * 86400), 500)
    on conflict (key, window_start) do update set count = 500`;
});
test.afterAll(async () => {
  if (sql) {
    await sql`delete from one.rate_limits where key = ${`email:${wsId}`}`.catch(() => undefined);
    await sql.end();
  }
  await page?.close();
});

const blocks = [{ type: "heading", text: "Spring is here" }, { type: "text", body: "Hi,\n\nTune-ups are 20% off." }];

test("broadcast: one refused call, then paused with everyone still queued and one notice", async () => {
  const r = page.request;
  const t = await call(r, "POST", "templates", { name: `Limit ${id}`, subject: `Limit ${id}`, blocks });
  const b = (await call(r, "POST", "broadcasts", { name: `Limit ${id}`, templateId: t.template.id })).broadcast;
  await call(r, "POST", `broadcasts/${b.id}/send`, {});
  let d: any;
  for (let i = 0; i < 20; i++) {
    await drain(r);
    d = await call(r, "GET", `broadcasts/${b.id}`);
    if ((await notices(r, `"Limit ${id}" is paused`)).length) break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  expect(d.broadcast.status, JSON.stringify(d.broadcast)).toBe("sending");
  const mine = d.messages.filter((m: any) => [A, B, C].includes(m.to));
  expect(mine, JSON.stringify(d.messages)).toHaveLength(3);
  expect(mine.every((m: any) => m.status === "queued"), JSON.stringify(mine)).toBe(true);
  expect(await used()).toBe(501); // exactly one call reached core
  const [mark] = await sql<{ value: any }[]>`select value from one.settings where workspace_id = ${wsId} and module_id = 'marketing' and key = 'email_paused'`;
  expect(mark?.value?.kind, "workspace pause recorded").toBe("workspace_daily");
  const n = await notices(r, `"Limit ${id}" is paused`);
  expect(n).toHaveLength(1);
  expect(n[0].body).toContain("today's email allowance");
  // more ticks: the chunk waits for the window (runAt tomorrow); no further calls, no second notice
  for (let i = 0; i < 3; i++) await drain(r);
  expect(await used()).toBe(501);
  expect(await notices(r, `"Limit ${id}" is paused`)).toHaveLength(1);
  const [job] = await sql<{ n: number }[]>`select count(*)::int n from one.jobs where workspace_id = ${wsId} and name = 'marketing.send.chunk'
    and status = 'pending' and run_at > now() + interval '1 minute' and payload->>'sendId' = ${b.id}`;
  expect(job!.n, "one chunk waits for the reset").toBe(1);
  // Stop sending still works while it waits: the queued people are not sent to later
  await call(r, "POST", `broadcasts/${b.id}/cancel`, {});
  const stopped = await call(r, "GET", `broadcasts/${b.id}`);
  expect(stopped.broadcast.status).toBe("cancelled");
  expect(stopped.messages.filter((m: any) => [A, B, C].includes(m.to) && m.status === "queued")).toHaveLength(0);
});

test("sequence: one refused call, due emails deferred to the reset, one notice to admins", async () => {
  const r = page.request;
  const t = await call(r, "POST", "templates", { name: `Seq ${id}`, subject: `Seq ${id}`, blocks });
  const seq = await call(r, "POST", "sequences", { name: `Seq ${id}`, trigger: { type: "manual" }, steps: [{ templateId: t.template.id, delayMinutes: 0 }] });
  const sid = seq.sequence.id as string;
  await call(r, "POST", `sequences/${sid}/activate`, {});
  const ids = (await sql<{ id: string }[]>`select id from one_marketing.contacts where workspace_id = ${wsId} and email = any(${[A, B, C]})`).map((x) => x.id);
  await call(r, "POST", `sequences/${sid}/enroll`, { contactIds: ids });
  // the broadcast test left the workspace paused; clear it so this test meets core's refusal itself
  await sql`delete from one.settings where workspace_id = ${wsId} and module_id = 'marketing' and key = 'email_paused'`;
  const before = await used();
  let n: any[] = [];
  for (let i = 0; i < 20 && !n.length; i++) {
    await drain(r);
    n = await notices(r, "Sequence emails are paused");
    if (!n.length) await new Promise((res) => setTimeout(res, 1000));
  }
  expect(n).toHaveLength(1);
  // Each enrollment queues its own tick and ticks run side by side, so up to one refused call per concurrent tick
  // before the workspace pause is recorded; after that, none.
  const afterRefusal = await used();
  expect(afterRefusal - before).toBeGreaterThanOrEqual(1);
  expect(afterRefusal - before).toBeLessThanOrEqual(3);
  const rows = await sql<{ next_run_at: Date; status: string }[]>`select next_run_at, status from one_marketing.enrollments where sequence_id = ${sid}`;
  expect(rows).toHaveLength(3);
  const tomorrow = new Date(); tomorrow.setUTCHours(24, 0, 0, 0);
  for (const e of rows) {
    expect(e.status).toBe("active");
    expect(new Date(e.next_run_at).getTime(), "deferred to the daily reset").toBeGreaterThanOrEqual(tomorrow.getTime());
  }
  const msgs = await sql<{ status: string; status_reason: string | null }[]>`select m.status, m.status_reason from one_marketing.messages m
    join one_marketing.enrollments e on e.id = m.enrollment_id where e.sequence_id = ${sid}`;
  // one row per (enrollment, step); concurrent ticks may refuse on the same row, so rows <= refused calls
  expect(msgs.length, JSON.stringify(msgs)).toBeGreaterThanOrEqual(1);
  expect(msgs.length).toBeLessThanOrEqual(afterRefusal - before);
  for (const m of msgs) { expect(m.status).toBe("failed"); expect(m.status_reason).toContain("Daily email limit"); }
  // a new person enrolled while paused: waits too, without calling core
  const D = `di-${id}@example.com`;
  const dId = (await call(r, "POST", "contacts", { email: D, name: "Di", consent: "express" })).contact.id as string;
  await call(r, "POST", `sequences/${sid}/enroll`, { contactIds: [dId] });
  for (let i = 0; i < 3; i++) await drain(r);
  expect(await used()).toBe(afterRefusal);
  const [di] = await sql<{ next_run_at: Date }[]>`select e.next_run_at from one_marketing.enrollments e where e.sequence_id = ${sid} and e.contact_id = ${dId}`;
  expect(new Date(di!.next_run_at).getTime()).toBeGreaterThanOrEqual(tomorrow.getTime());
  expect(await notices(r, "Sequence emails are paused")).toHaveLength(1);
});
