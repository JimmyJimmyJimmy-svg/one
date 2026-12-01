/**
 * Design inventory capture: read-only navigation that screenshots every route in a route list at 1440 / 768 / 390,
 * light + dark, per state (populated / empty / error / loading). Never part of the regular suites.
 * Run: npx playwright test -c swarm/tools/capture/capture.config.ts capture.spec.ts   (see README.md)
 *
 * Env:
 *   INV_ROUTES   route-list JSON (schema: README.md "Route list"); required, the spec skips without it
 *   INV_OUT      screenshots folder (default ./design-inventory/screenshots)
 *   INV_LOG      JSONL manifest, one line per shot (default <INV_OUT>/../capture_<routes basename>.jsonl)
 *   INV_AUTH     folder with storage states owner.json / member.json / empty.json (made by auth-setup.spec.ts)
 *   INV_DEMO_WS  workspace slug with demo data (default "demo"); {ws} becomes it for populated / error / loading
 *   INV_EMPTY_WS slug of the empty workspace (default: INV_AUTH/empty_slug); {ws} becomes it for state "empty"
 *   INV_SCROLL   selector of the element the app shell scrolls in (default "#one-main"; "" = the document)
 *   INV_HEADERS  optional JSON object of extra HTTP headers (e.g. a preview-protection bypass header)
 *   INV_ONLY     optional comma list of route ids to (re)capture
 *   INV_WIDTHS / INV_THEMES  optional subsets ("1440,390" / "light")
 * File name: <app>__<route>__<state>__<width>__<theme>.png
 */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

type Step = { click?: { role: string; name: string; exact?: boolean; nth?: number }; press?: string; wait?: number; scroll?: "bottom" };
type Route = {
  app: string; id: string; path: string; states: string[];
  account?: "owner" | "member" | "public";
  from?: { page: string; linkPattern: string };       // resolve {param}s in demo: first <a href> matching linkPattern on page
  errorPath?: string;                                   // explicit path for state "error" (default: path with ids -> "does-not-exist")
  open?: Step[];                                        // steps after load (dialogs, drawers, tabs); same for every state
  emptyPath?: string;                                   // explicit path for state "empty" (default: path with {ws} = empty slug)
  note?: string;
};

const ROUTES_FILE = process.env.INV_ROUTES ?? "";
const OUT = process.env.INV_OUT ?? join(process.cwd(), "design-inventory", "screenshots");
const LOG = process.env.INV_LOG ?? join(dirname(OUT), `capture_${basename(ROUTES_FILE || "none", ".json")}.jsonl`);
const AUTH = process.env.INV_AUTH ?? join(process.cwd(), "design-inventory", "auth");
const DEMO_WS = process.env.INV_DEMO_WS ?? "demo";
const SCROLL = process.env.INV_SCROLL ?? "#one-main";
const HEADERS: Record<string, string> = process.env.INV_HEADERS ? JSON.parse(process.env.INV_HEADERS) : {};
const EMPTY_WS = process.env.INV_EMPTY_WS ?? (existsSync(join(AUTH, "empty_slug")) ? readFileSync(join(AUTH, "empty_slug"), "utf8").trim() : "");
const ONLY = (process.env.INV_ONLY ?? "").split(",").filter(Boolean);
const ALL_W = [
  { w: 1440, h: 900, mobile: false },
  { w: 768, h: 1024, mobile: false },
  { w: 390, h: 844, mobile: true },
];
const WIDTHS = ALL_W.filter((v) => !process.env.INV_WIDTHS || process.env.INV_WIDTHS.split(",").includes(String(v.w)));
const THEMES = (process.env.INV_THEMES ?? "light,dark").split(",") as ("light" | "dark")[];

test.skip(!ROUTES_FILE, "design inventory: set INV_ROUTES");
test.describe.configure({ timeout: 3_600_000 });

const routes: Route[] = ROUTES_FILE ? (JSON.parse(readFileSync(ROUTES_FILE, "utf8")) as { routes: Route[] }).routes.filter((r) => !ONLY.length || ONLY.includes(r.id)) : [];

function log(rec: Record<string, unknown>) {
  mkdirSync(dirname(LOG), { recursive: true });
  appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...rec }) + "\n");
}

async function runSteps(page: Page, steps: Step[] | undefined) {
  for (const s of steps ?? []) {
    if (s.click) {
      const loc = page.getByRole(s.click.role as Parameters<Page["getByRole"]>[0], { name: s.click.name, exact: s.click.exact });
      await loc.nth(s.click.nth ?? 0).click({ timeout: 10_000 });
    }
    if (s.press) await page.keyboard.press(s.press);
    if (s.scroll === "bottom") await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(s.wait ?? 400);
  }
}

const resolved = new Map<string, string>();
async function resolvePath(page: Page, r: Route, ws: string): Promise<string | null> {
  let p = r.path.replaceAll("{ws}", ws);
  if (!/\{[a-zA-Z]+\}/.test(p)) return p;
  if (!r.from) return null;
  const key = `${r.id}@${ws}`;
  if (resolved.has(key)) return resolved.get(key)!;
  await page.goto(r.from.page.replaceAll("{ws}", ws));
  await page.waitForLoadState("networkidle").catch(() => undefined);
  const re = new RegExp(r.from.linkPattern.replaceAll("{ws}", ws));
  const hrefs = await page.locator("a[href]").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? ""));
  const hit = hrefs.map((h) => h.split("#")[0] ?? "").find((h) => re.test(h.split("?")[0] ?? ""));
  if (hit) resolved.set(key, hit);
  return hit ?? null;
}

function errorPathOf(r: Route, ws: string) {
  if (r.errorPath) return r.errorPath.replaceAll("{ws}", ws);
  return r.path.replaceAll("{ws}", ws).replace(/\{[a-zA-Z]+\}/g, "does-not-exist");
}

async function shoot(browser: Browser, theme: "light" | "dark", v: (typeof ALL_W)[number], account: string, list: Route[]) {
  const storage = account === "public" ? undefined : join(AUTH, `${account}.json`);
  if (storage && !existsSync(storage)) throw new Error(`missing storage state ${storage} (run auth-setup.spec.ts first)`);
  const ctx = await browser.newContext({
    viewport: { width: v.w, height: v.h }, isMobile: v.mobile, hasTouch: v.mobile, colorScheme: theme, storageState: storage,
    extraHTTPHeaders: HEADERS,
  });
  const page = await ctx.newPage();
  const mutating: string[] = [];
  page.on("request", (req) => { if (!["GET", "HEAD", "OPTIONS"].includes(req.method())) mutating.push(`${req.method()} ${new URL(req.url()).pathname}`); });
  for (const r of list) {
    for (const state of r.states) {
      const file = `${r.app}__${r.id}__${state}__${v.w}__${theme}.png`;
      const rec: Record<string, unknown> = { file, app: r.app, route: r.id, state, width: v.w, theme, account };
      try {
        let url: string | null;
        if (state === "error") url = errorPathOf(r, DEMO_WS);
        else if (state === "empty") {
          if (!EMPTY_WS) { log({ ...rec, status: "skipped", note: "no INV_EMPTY_WS" }); continue; }
          url = r.emptyPath ? r.emptyPath.replaceAll("{ws}", EMPTY_WS) : await resolvePath(page, r, EMPTY_WS);
        } else url = await resolvePath(page, r, DEMO_WS);
        if (!url) { log({ ...rec, status: "skipped", note: "could not resolve a concrete path" }); continue; }
        mutating.length = 0;
        if (state === "loading") {
          // Hold client data requests (fetch/xhr, incl. RSC) so whatever the page shows while waiting is visible.
          await page.route("**/*", async (route) => {
            const t = route.request().resourceType();
            if (t === "fetch" || t === "xhr") { await new Promise((res) => setTimeout(res, 8000)); await route.continue().catch(() => undefined); }
            else await route.continue();
          });
          await page.goto(url, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(1200);
          // Server-streamed fallbacks finish before this shot, so "loading" equals "populated" for screens rendered
          // on the server; say so in the route notes rather than trusting the image.
        } else {
          let resp = await page.goto(url);
          // A proxy/tunnel error page (HTTP >= 500, e.g. Cloudflare 530) is not the app: retry once, then fail the shot.
          if ((resp?.status() ?? 200) >= 500) { await page.waitForTimeout(3000); resp = await page.goto(url); }
          rec.http = resp?.status();
          if ((rec.http as number) >= 500) throw new Error(`HTTP ${rec.http as number} (tunnel/server error page)`);
          await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
          await runSteps(page, r.open);
          // Park the mouse (no hover pill on the row under it) and let open animations (160 ms fades) finish.
          await page.mouse.move(v.w - 2, v.h - 2);
          await page.waitForTimeout(500);
        }
        rec.url = new URL(page.url()).pathname;
        rec.overflow_px = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        // When the shell scrolls inside an element, document overflow never fires: measure that element and list
        // children that stick out past its right edge outside an intended horizontal scroller.
        const mo = await page.evaluate((sel) => {
          const m = sel ? document.querySelector(sel) : null;
          if (!m) return null;
          const edge = m.getBoundingClientRect().right + 1;
          const scroller = (e: Element) => { for (let a = e.parentElement; a && a !== m; a = a.parentElement) { const o = getComputedStyle(a).overflowX; if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true; } return false; };
          const wide: string[] = [];
          for (const e of m.querySelectorAll("*")) {
            const r = (e as HTMLElement).getBoundingClientRect();
            if (r.width > 0 && r.right > edge && !scroller(e)) { const c = (e.getAttribute("class") ?? "").slice(0, 60); wide.push(`${e.tagName.toLowerCase()}${c ? "." + c.replace(/\s+/g, ".") : ""} +${Math.round(r.right - edge + 1)}`); if (wide.length >= 5) break; }
          }
          return { px: m.scrollWidth - m.clientWidth, wide };
        }, SCROLL);
        if (mo) { rec.main_overflow_px = mo.px; if (mo.wide.length) rec.main_wide = mo.wide; }
        mkdirSync(OUT, { recursive: true });
        // When the shell scrolls inside an element, fullPage alone stops at the viewport: grow the viewport by the
        // hidden height (cap 8000 px), shoot, restore.
        // Not when an overlay (dialog, menu, sheet) is open: growing would stretch or re-centre it.
        const extra = state === "loading" ? 0 : await page.evaluate((sel) => {
          const overlay = [...document.querySelectorAll('[role="dialog"],[role="menu"],[role="listbox"],[aria-modal="true"]')]
            .some((e) => { const r = (e as HTMLElement).getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          const m = sel ? document.querySelector(sel) : null;
          return overlay || !m ? 0 : Math.max(0, m.scrollHeight - m.clientHeight);
        }, SCROLL);
        if (extra > 0) { await page.setViewportSize({ width: v.w, height: Math.min(v.h + extra, 8000) }); await page.waitForTimeout(300); rec.content_height = v.h + extra; }
        await page.screenshot({ path: join(OUT, file), fullPage: true, timeout: 30_000, animations: "disabled" }); // finite fades end before the shot
        if (extra > 0) await page.setViewportSize({ width: v.w, height: v.h });
        if (mutating.length) rec.mutating_requests = [...mutating];
        log({ ...rec, status: "ok" });
      } catch (e) {
        log({ ...rec, status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
      } finally {
        if (state === "loading") await page.unroute("**/*").catch(() => undefined);
      }
    }
  }
  await ctx.close();
}

for (const theme of THEMES)
  for (const v of WIDTHS)
    test(`design inventory ${basename(ROUTES_FILE || "none")} @ ${v.w} ${theme}`, async ({ browser }) => {
      for (const account of ["owner", "member", "public"]) {
        const list = routes.filter((r) => (r.account ?? "owner") === account);
        const main = list.map((r) => ({ ...r, states: r.states.filter((s) => s !== "empty") })).filter((r) => r.states.length);
        if (main.length) await shoot(browser, theme, v, account, main);
        // State "empty" always runs as the empty workspace's owner (demo accounts are not members there).
        const empty = list.filter((r) => r.states.includes("empty")).map((r) => ({ ...r, states: ["empty"] }));
        if (empty.length) await shoot(browser, theme, v, "empty", empty);
      }
      expect(true).toBe(true);
    });
