/**
 * W3 speed: sequential DB round trips of Marketing's own pages (target <= 6 per page, core 2026-11-28 07:15Z).
 * Needs the round-trip meter (a small proxy you run yourself; not shipped): a proxy in front of the DB that delays every
 * DB answer by D ms, controlled over RT_CTRL (http://127.0.0.1:65430). Round trips of a page = extra server time at
 * delay D, minus the same for a Marketing URL that renders no data (the shell's share), divided by D.
 * Skipped without RT_CTRL. Prints "PERF_MARKETING {...}".
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

const CTRL = process.env.RT_CTRL;
test.skip(!CTRL, "needs RT_CTRL (round-trip meter proxy)");
test.describe.configure({ mode: "serial", timeout: 900_000 });

const D = Number(process.env.RT_DELAY_MS ?? 150);
const N = Number(process.env.RT_N ?? 3);
const MAX_RT = 6;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const setDelay = async (r: APIRequestContext, ms: number) => expect((await r.get(`${CTRL}/delay?ms=${ms}`)).ok()).toBeTruthy();

test("Marketing pages: sequential DB round trips", async ({ page }) => {
  test.setTimeout(900_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["marketing"] });
  const r = page.request;
  const api = async (method: string, p: string, data?: unknown) => {
    const res = await r.fetch(`/api/w/${slug}/marketing/${p}`, { method, data, headers: { "content-type": "application/json" } });
    const body = await res.json().catch(() => ({}));
    expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
    return body as any;
  };
  // Not a first run: a goal, a test and a campaign (the Overview then reads tiles, tests, calendar, goals, campaigns).
  const run = uid();
  const goalId = (await api("POST", "plan/goals", { title: `Perf goal ${run}` })).id;
  const testId = (await api("POST", "plan/hypotheses", { strategyId: goalId, statement: "Quote form converts 5%", metricKey: "form_conversion_rate", target: 5 })).id;
  await api("POST", "campaigns", { name: `Perf campaign ${run}`, strategyId: goalId, hypothesisId: testId, channels: ["email", "web"] });
  const seqId = (await api("POST", "email/sequences", { name: `Perf sequence ${run}` })).sequence.id as string;

  const base = `/w/${slug}/marketing`;
  const pages: Record<string, string> = {
    overview: base, email: `${base}/email`, sequences: `${base}/email/sequences`, sequence: `${base}/email/sequences/${seqId}`, sites: `${base}/sites`,
  };
  const shell = `${base}/no-such-page-${run}`; // module "not found": shell + no Marketing data
  await warmUp(r, [shell, ...Object.values(pages)]);

  const time = async (url: string) => {
    const xs: number[] = [];
    for (let i = 0; i < N; i++) {
      const t = Date.now();
      const res = await r.get(url);
      expect(res.status(), url).toBe(200);
      xs.push(Date.now() - t);
    }
    return median(xs);
  };
  const at = async (ms: number) => {
    await setDelay(r, ms);
    const out: Record<string, number> = { shell: await time(shell) };
    for (const [k, u] of Object.entries(pages)) out[k] = await time(u);
    return out;
  };
  let t0: Record<string, number>, tD: Record<string, number>;
  try {
    t0 = await at(0);
    tD = await at(D);
  } finally {
    await setDelay(r, 0);
  }
  const shellRt = (tD.shell! - t0.shell!) / D;
  const rts = Object.fromEntries(Object.keys(pages).map((k) => [k, Math.round(((tD[k]! - t0[k]!) / D - shellRt) * 10) / 10]));
  console.log("PERF_MARKETING " + JSON.stringify({ delayMs: D, n: N, shellRt: Math.round(shellRt * 10) / 10, roundTrips: rts, ms0: t0, msD: tD }));
  for (const [k, v] of Object.entries(rts)) expect.soft(v, `${k}: ${v} sequential DB round trips (max ${MAX_RT})`).toBeLessThanOrEqual(MAX_RT + 0.5);
});
