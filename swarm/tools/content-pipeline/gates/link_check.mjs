// G10 links (README "Gates"). Outbound links from the page JSON (product urls, sources) or a rendered
// HTML file: referral/affiliate params, links to images (logos), repo links, then a real-browser fetch (one retry);
// anything not 2xx/3xx-to-2xx fails. Usage: node link_check.mjs <slug|dir|file.json> | --html <file> [--offline]
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { loadPage, comparisonOf, finish, REFERRAL_PARAMS, CONFIG } from "./lib.mjs";
const require = createRequire(process.env.PLAYWRIGHT_FROM || path.join(process.cwd(), "package.json"));

const a = process.argv.slice(2);
const offline = a.includes("--offline");
let urls = [], slug = "", dir = null;
if (a[0] === "--html") {
  const html = fs.readFileSync(a[1], "utf8"); slug = a[1];
  urls = [...html.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"/gi)].map((m) => m[1]).filter((u) => { try { return !CONFIG.ownSiteHosts.includes(new URL(u).hostname.replace(/^www\./, "")); } catch { return true; } });
} else {
  const pg = loadPage(a[0]); slug = pg.slug; dir = pg.dir;
  const c = comparisonOf(pg) || {};
  urls = [...(c.products || []).map((p) => p.url).filter((u) => u && /^https?:/.test(u)), ...Object.values(c.sources || {}).map((s) => s.url)];
}
urls = [...new Set(urls)];
const F = [], W = [], res = [];
for (const u of urls) {
  if (REFERRAL_PARAMS.test(u)) F.push(`${u}: referral/tracking parameter`);
  if (/\.(png|jpe?g|svg|webp|gif)(\?|$)/i.test(u)) F.push(`${u}: links to an image (no competitor logos/images)`);
}
if (!offline && urls.length) {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ userAgent: process.env.ONE_FETCH_UA || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36" });
  for (const u of urls) {
    let st = null;
    for (let i = 0; i < 2 && !(st >= 200 && st < 400); i++) { const p = await ctx.newPage(); try { st = (await p.goto(u, { waitUntil: "domcontentloaded", timeout: 40000 }))?.status() ?? null; } catch (e) { st = null; } await p.close(); }
    res.push({ url: u, status: st });
    if (!(st >= 200 && st < 400)) (st === 403 || st === 429 ? W : F).push(`${u}: HTTP ${st ?? "error"}${st === 403 || st === 429 ? " (bot block; confirm by hand)" : ""}`);
  }
  await browser.close();
}
finish("G10_links", slug, F, W, { urls: urls.length, results: res }, dir);
