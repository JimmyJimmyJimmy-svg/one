// Save a rendered copy of a source page (claim log field `archive`). Usage:
//   node archive_source.mjs <page-dir> <url> [--expand] [--wait-ms N]
// Writes <page-dir>/archive/<sha8>/{page.html,page.txt,page_all.txt,page.png,meta.json} and prints one JSON line:
//   {"url","final_url","status","archive":{html,text,png,sha256},"retrieved_at"}
// page.txt = visible text (innerText) -> sha256 is of this file. page_all.txt = all text incl. collapsed sections
// (FAQ accordions, hidden tabs), scripts/styles removed; G2 accepts a quote found there but marks it `hidden_text`.
// --expand clicks closed <details>, [aria-expanded=false] toggles and "monthly/annual" stays as loaded (no billing
// toggle clicks: the default view is what a reader sees first).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { sha256, REFERRAL_PARAMS } from "./gates/lib.mjs";
import { acquireSlot, releaseSlot } from "./browser_slot.mjs";
// Playwright is resolved from the current directory (your checkout), or from PLAYWRIGHT_FROM (a package.json path).
const require = createRequire(process.env.PLAYWRIGHT_FROM || path.join(process.cwd(), "package.json"));
const { chromium } = require("playwright");

const [dir, url, ...rest] = process.argv.slice(2);
if (!dir || !url) { console.error("usage: archive_source.mjs <page-dir> <url> [--expand] [--wait-ms N]"); process.exit(2); }
if (REFERRAL_PARAMS.test(url)) { console.error(`refusing URL with referral/tracking params: ${url}`); process.exit(2); }
const expand = rest.includes("--expand");
const waitMs = +(rest[rest.indexOf("--wait-ms") + 1] || 2500) || 2500;
const UA = process.env.ONE_FETCH_UA || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";

async function once() {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  try {
    const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "America/New_York" });
    const page = await ctx.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    // dismiss common cookie banners without accepting tracking where a reject exists
    for (const t of ["Reject all", "Reject All", "Decline", "Only necessary", "Necessary only", "Accept all", "Accept All", "Accept", "I agree", "Got it"]) {
      const b = page.getByRole("button", { name: t, exact: true });
      if (await b.count().catch(() => 0)) { await b.first().click({ timeout: 2000 }).catch(() => {}); break; }
    }
    // scroll to trigger lazy content
    for (let y = 0; y < 30; y++) { const done = await page.evaluate(() => { window.scrollBy(0, 900); return window.scrollY + innerHeight >= document.body.scrollHeight - 5; }); await page.waitForTimeout(150); if (done) break; }
    if (expand) {
      await page.evaluate(() => { document.querySelectorAll("details:not([open])").forEach((d) => d.setAttribute("open", "")); });
      const toggles = await page.$$("[aria-expanded='false']");
      for (const t of toggles.slice(0, 80)) await t.click({ timeout: 800 }).catch(() => {});
    }
    await page.waitForTimeout(waitMs);
    await page.evaluate(() => window.scrollTo(0, 0));
    const html = await page.content();
    const text = await page.evaluate(() => document.body.innerText);
    const all = await page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll("script,style,noscript,template,svg").forEach((n) => n.remove()); return c.textContent.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n"); });
    const title = await page.title();
    const png = await page.screenshot({ fullPage: true, timeout: 30000 }).catch(() => page.screenshot());
    return { status: resp?.status() ?? null, final_url: page.url(), html, text, all, title, png };
  } finally { await browser.close(); }
}

// Fallback for sites that refuse the automated browser but serve plain requests (seen on several large vendors): fetch the HTML with curl, then render that saved HTML (scripts off) for text and a screenshot.
// meta.fetch = "curl" so a checker knows the copy is the server HTML, not the in-browser page.
import { execFileSync } from "node:child_process";
const isBlocked = (x) => !x || x.status >= 400 || x.text.length < 400 || /access denied|are you a robot|verify you are human|just a moment|attention required/i.test(x.text.slice(0, 2000));
async function viaCurl() {
  const html = execFileSync("curl", ["-sSL", "--compressed", "--max-time", "45", "-A", UA, "-H", "Accept-Language: en-US,en;q=0.9", "-w", "\n%{http_code} %{url_effective}", url], { encoding: "utf8", maxBuffer: 64 << 20 });
  const i = html.lastIndexOf("\n"); const [code, eff] = html.slice(i + 1).split(" "); const body = html.slice(0, i);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false })).newPage();
    await page.route("**/*", (rt) => rt.request().resourceType() === "document" ? rt.continue() : rt.abort());
    await page.setContent(body, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (expand) await page.evaluate(() => document.querySelectorAll("details:not([open])").forEach((d) => d.setAttribute("open", "")));
    const text = await page.evaluate(() => document.body?.innerText || "");
    const all = await page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll("script,style,noscript,template,svg").forEach((n) => n.remove()); return c.textContent.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n"); });
    const png = await page.screenshot({ fullPage: true, timeout: 30000 }).catch(() => page.screenshot());
    return { status: +code, final_url: eff, html: body, text, all, title: await page.title(), png, fetch: "curl" };
  } finally { await browser.close(); }
}
let r, err;
await acquireSlot();
for (let attempt = 0; attempt < 2 && !r; attempt++) { try { r = await once(); } catch (e) { err = e; } }
if (isBlocked(r)) { try { const c = await viaCurl(); if (!isBlocked(c)) r = c; } catch (e) { err = err || e; } }
releaseSlot();
if (!r) { console.log(JSON.stringify({ url, error: String(err?.message || err).slice(0, 300) })); process.exit(1); }
const h = sha256(r.text);
const rel = `archive/${h.slice(0, 8)}`;
const out = path.join(dir, rel);
fs.mkdirSync(out, { recursive: true });
const retrieved_at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
fs.writeFileSync(path.join(out, "page.html"), r.html);
fs.writeFileSync(path.join(out, "page.txt"), r.text);
fs.writeFileSync(path.join(out, "page_all.txt"), r.all);
fs.writeFileSync(path.join(out, "page.png"), r.png);
const meta = { url, fetch: r.fetch || "browser", final_url: r.final_url, status: r.status, title: r.title, retrieved_at, archive: { html: `${rel}/page.html`, text: `${rel}/page.txt`, png: `${rel}/page.png`, sha256: h }, text_chars: r.text.length };
fs.writeFileSync(path.join(out, "meta.json"), JSON.stringify(meta, null, 1));
const blocked = r.status >= 400 || r.text.length < 400 || /access denied|are you a robot|verify you are human|just a moment|attention required/i.test(r.text.slice(0, 2000));
console.log(JSON.stringify({ ...meta, blocked }));
process.exit(blocked ? 3 : 0);
