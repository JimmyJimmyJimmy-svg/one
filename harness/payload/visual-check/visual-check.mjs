#!/usr/bin/env node
// visual-check — renders pages at phone, tablet and desktop widths, takes screenshots, and runs the layout and
// legibility checks that a screenshot review reliably misses. Run it before any visual review; it does not replace
// one (it cannot judge whether a design is good or distinctive, only whether it is broken).
//
//   visual-check [--out DIR] [--strict] URL [URL ...]
//
// Writes DIR/<page>__<width>__{top,scrolled,full}.png, DIR/report.json and DIR/REPORT.md.
// Exit 0 = no FAIL findings; 1 = at least one FAIL (with --strict, WARN also fails); 2 = usage / could not load.
import { chromium } from "playwright-core";
import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
let out = "visual-check", strict = false;
const urls = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") out = args[++i];
  else if (args[i] === "--strict") strict = true;
  else if (args[i] === "-h" || args[i] === "--help") { console.log(fs.readFileSync(new URL(import.meta.url)).toString().split("\n").slice(1, 9).map(l => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
  else urls.push(args[i]);
}
if (!urls.length) { console.error("usage: visual-check [--out DIR] [--strict] URL [URL ...]"); process.exit(2); }
fs.mkdirSync(out, { recursive: true });

const VIEWPORTS = [
  { w: 320, h: 700, mobile: true }, { w: 390, h: 844, mobile: true }, { w: 768, h: 1024, mobile: false },
  { w: 1024, h: 768, mobile: false }, { w: 1440, h: 900, mobile: false },
];
const DEFAULT_FACES = /^(inter|roboto|arial|helvetica|helvetica neue|system-ui|-apple-system|blinkmacsystemfont|segoe ui|open sans|sans-serif|ui-sans-serif)$/i;

// Runs inside the page. Returns findings for this viewport and scroll state.
function audit({ vw, mobile, scrolled, faces }) {
  const DEFAULT_FACES = new RegExp(faces, "i");
  const F = [];
  const add = (level, check, detail, el) => F.push({ level, check, detail, where: el ? describe(el) : null });
  function describe(el) {
    const t = (el.innerText || el.alt || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 60);
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
    return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls}${t ? ` "${t}"` : ""}`;
  }
  const visible = (el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && parseFloat(s.opacity) > 0.05;
  };
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const blend = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  function background(el) { // effective solid background; null when an image/gradient sits behind the text
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== "none") return null;
      const c = parse(s.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
    return bg;
  }
  const doc = document.documentElement;

  if (!scrolled) {
    if (!document.querySelector('meta[name="viewport"]')) add("FAIL", "viewport-meta", "no <meta name=viewport>: phones render the desktop layout zoomed out");
    // 1. horizontal scroll, and who causes it
    if (doc.scrollWidth > vw + 1) {
      const culprits = [...document.querySelectorAll("body *")].filter(e => visible(e) && e.getBoundingClientRect().right > vw + 1)
        .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right).slice(0, 5);
      add("FAIL", "horizontal-scroll", `page is ${doc.scrollWidth}px wide in a ${vw}px viewport; widest: ${culprits.map(describe).join(" | ")}`);
    }
    // 2. controls outside their container
    for (const e of document.querySelectorAll("input, select, textarea, button, form, [role=button]")) {
      if (!visible(e) || !e.parentElement) continue;
      const r = e.getBoundingClientRect(), p = e.parentElement.getBoundingClientRect();
      if (r.right > p.right + 2 || r.left < p.left - 2 || r.right > vw + 1 || r.left < -1)
        add("FAIL", "control-out-of-bounds", `extends ${Math.round(Math.max(r.right - p.right, p.left - r.left, r.right - vw, -r.left))}px past its container or the screen`, e);
    }
    // 3. images: broken, and the same picture in two content slots
    const seen = new Map();
    for (const img of document.images) {
      if (!visible(img)) continue;
      if (img.complete && img.naturalWidth === 0) add("FAIL", "broken-image", img.currentSrc || img.src, img);
      const r = img.getBoundingClientRect();
      if (r.width >= 120 && r.height >= 80) { const k = (img.currentSrc || img.src).split("?")[0]; if (k) { if (seen.has(k)) add("FAIL", "repeated-image", `same image as ${seen.get(k)}: every slot needs its own picture (or leave it out)`, img); else seen.set(k, describe(img)); } }
      if (r.width > 40 && img.naturalWidth && img.naturalHeight) {
        const drift = Math.abs((r.width / r.height) / (img.naturalWidth / img.naturalHeight) - 1), fit = getComputedStyle(img).objectFit;
        if (drift > 0.08 && (fit === "fill" || !fit)) add("FAIL", "stretched-image", `rendered aspect differs from the file by ${Math.round(drift * 100)}% (use object-fit: cover)`, img);
      }
    }
    // 4. leftover / broken text
    const text = document.body.innerText;
    for (const [re, what] of [[/lorem ipsum/i, "lorem ipsum"], [/\bTODO\b|\bFIXME\b|\bTBD\b/, "TODO/TBD"], [/\[object Object\]|\bundefined\b|\bNaN\b/, "a rendering bug (undefined/NaN/[object Object])"], [/(^|\s)\*\*\S|^#{1,4} /m, "literal markdown (** or #)"], [/your (headline|company|tagline) here/i, "template placeholder copy"]]) {
      const m = text.match(re); if (m) add("FAIL", "leftover-text", `${what}: "…${text.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\s+/g, " ")}…"`);
    }
    // 5. type: fallback fonts, tiny text, default typefaces, input zoom on phones
    const cv = document.createElement("canvas").getContext("2d"), sample = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789";
    const width = (f) => { cv.font = f; return cv.measureText(sample).width; };
    const families = new Map();
    for (const e of document.querySelectorAll("body *")) {
      if (!visible(e) || ![...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
      const s = getComputedStyle(e), fam = s.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""), size = parseFloat(s.fontSize);
      families.set(fam, (families.get(fam) || 0) + 1);
      if (size < 12) add("WARN", "tiny-text", `${size}px text (nothing readable under 12px)`, e);
      else if (mobile && size < 14 && !/^(small|sup|sub)$/i.test(e.tagName)) add("WARN", "small-mobile-text", `${size}px text on a phone (body text 16px; nothing under 14px)`, e);
      if (parseInt(s.fontWeight) <= 300 && size < 24) add("WARN", "thin-text", `weight ${s.fontWeight} at ${size}px disappears on phones`, e);
    }
    for (const [fam] of families) {
      if (/^(serif|sans-serif|monospace|system-ui|ui-[a-z-]+|-apple-system|blinkmacsystemfont|cursive|fantasy)$/i.test(fam)) continue;
      if (width(`16px "${fam}", monospace`) === width("16px monospace") && width(`16px "${fam}", serif`) === width("16px serif"))
        /^(georgia|times new roman|times|arial|helvetica|helvetica neue|verdana|tahoma|trebuchet ms|courier new|segoe ui|roboto|palatino|garamond|baskerville)$/i.test(fam)
          ? add("WARN", "font-system-only", `"${fam}" is not installed here and is not loaded as a web font; it renders only where the visitor's device has it`)
          : add("FAIL", "font-not-loaded", `"${fam}" is asked for but not available; the browser falls back to a default face`);
    }
    const heading = document.querySelector("h1") || document.querySelector("h2");
    const top = [...families.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
    const hfam = heading ? getComputedStyle(heading).fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "") : null;
    if (vw === 1440 && hfam && DEFAULT_FACES.test(hfam) && top[0] && DEFAULT_FACES.test(top[0]))
      add("WARN", "default-typeface", `headings and body both use a default face (${hfam}); choose type on purpose (see the design handbook)`);
    if (mobile) for (const e of document.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea"))
      if (visible(e) && parseFloat(getComputedStyle(e).fontSize) < 16) add("FAIL", "input-zoom", `${getComputedStyle(e).fontSize} input: iPhones zoom the page when it is focused (use 16px+)`, e);
    // 6. tap targets on phones (inline links inside running text are exempt)
    if (mobile) for (const e of document.querySelectorAll("a, button, [role=button], input, select, summary")) {
      if (!visible(e) || (e.tagName === "A" && e.closest("p, li") && getComputedStyle(e).display === "inline")) continue;
      const r = e.getBoundingClientRect(), m = Math.min(r.width, r.height);
      if (m < 32) add("FAIL", "tap-target", `${Math.round(r.width)}x${Math.round(r.height)}px (44px minimum)`, e);
      else if (m < 44) add("WARN", "tap-target", `${Math.round(r.width)}x${Math.round(r.height)}px (44px minimum)`, e);
    }
    // 7. the first screen: one headline, not too long; a primary action visible
    const h1s = [...document.querySelectorAll("h1")].filter(visible);
    if (h1s.length !== 1) add("WARN", "h1-count", `${h1s.length} visible h1 elements (expected 1)`);
    if (h1s[0]) {
      const lh = parseFloat(getComputedStyle(h1s[0]).lineHeight) || parseFloat(getComputedStyle(h1s[0]).fontSize) * 1.2;
      const lines = Math.round(h1s[0].getBoundingClientRect().height / lh), max = mobile ? 3 : 2;
      if (lines > max) add("WARN", "headline-lines", `headline wraps to ${lines} lines (max ${max} at this width)`, h1s[0]);
    }
    const cta = [...document.querySelectorAll("a, button")].some(e => visible(e) && e.getBoundingClientRect().top < innerHeight && e.getBoundingClientRect().bottom > 0 &&
      (e.tagName === "BUTTON" || (parse(getComputedStyle(e).backgroundColor)?.a || 0) > 0.5 || /btn|button|cta/i.test(e.className)));
    if (!cta && (vw === 390 || vw === 1440)) add("WARN", "no-action-above-fold", "no button-like action visible on the first screen");
  }
  // 8. contrast (both states: sticky and fixed bars are judged against their own background)
  const done = new Set();
  for (const e of document.querySelectorAll("body *")) {
    if (!visible(e) || ![...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const pos = (() => { for (let n = e; n; n = n.parentElement) { const p = getComputedStyle(n).position; if (p === "fixed" || p === "sticky") return n; } return null; })();
    if (scrolled && !pos) continue;
    const r = e.getBoundingClientRect(); if (r.bottom < 0 || r.top > innerHeight * (scrolled ? 1 : 50)) continue;
    const s = getComputedStyle(e), fg = parse(s.color), bg = background(e); if (!fg || !bg) continue;
    const size = parseFloat(s.fontSize), large = size >= 24 || (size >= 18.66 && parseInt(s.fontWeight) >= 700);
    const cr = ratio(fg.a < 1 ? blend(fg, bg) : fg, bg), need = large ? 3 : 4.5;
    const key = `${s.color}|${bg.r},${bg.g},${bg.b}|${large}`;
    if (cr < need && !done.has(key)) { done.add(key); add("FAIL", pos ? "contrast-sticky" : "contrast", `${cr.toFixed(2)}:1 (needs ${need}:1) ${s.color} on rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})`, e); }
  }
  if (!scrolled) for (const e of document.querySelectorAll("header, nav, body *")) {
    const s = getComputedStyle(e);
    if ((s.position === "fixed" || s.position === "sticky") && s.backdropFilter && s.backdropFilter !== "none" && visible(e)) {
      add("WARN", "sticky-backdrop-blur", "backdrop-filter on a fixed/sticky bar traps fixed mobile menus; use a solid background", e); break;
    }
  }
  return F;
}

const slug = (u) => { try { const x = new URL(u); return ((x.host.split(":")[0].split(".")[0] + x.pathname).replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") || "page").slice(0, 60); } catch { return "page"; } };
const report = { generated_at: new Date().toISOString(), viewports: VIEWPORTS.map(v => v.w), pages: [] };
const browser = await chromium.launch();
let loadFailures = 0;
try {
  for (const url of urls) {
    const page_ = { url, findings: [], screenshots: [], errors: [] };
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: vp.mobile ? 2 : 1, isMobile: vp.mobile, hasTouch: vp.mobile });
      const page = await ctx.newPage();
      page.on("pageerror", e => page_.errors.push({ w: vp.w, level: "FAIL", msg: "script error: " + e.message.slice(0, 200) }));
      page.on("console", m => { if (m.type() === "error") page_.errors.push({ w: vp.w, level: "WARN", msg: "console error: " + m.text().slice(0, 200) }); });
      try {
        const res = await page.goto(url, { waitUntil: "load", timeout: 45000 });
        if (res && res.status() >= 400) page_.errors.push({ w: vp.w, level: "FAIL", msg: `HTTP ${res.status()}` });
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
        await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += innerHeight) { scrollTo(0, y); await new Promise(r => setTimeout(r, 80)); } scrollTo(0, 0); });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(500);
        const base = path.join(out, `${slug(url)}__${vp.w}`);
        await page.screenshot({ path: `${base}__top.png` });
        for (const f of await page.evaluate(audit, { vw: vp.w, mobile: vp.mobile, scrolled: false, faces: DEFAULT_FACES.source })) page_.findings.push({ w: vp.w, ...f });
        await page.evaluate(() => scrollTo(0, Math.min(innerHeight * 1.5, document.body.scrollHeight - innerHeight)));
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${base}__scrolled.png` });
        for (const f of await page.evaluate(audit, { vw: vp.w, mobile: vp.mobile, scrolled: true, faces: DEFAULT_FACES.source })) page_.findings.push({ w: vp.w, ...f, scrolled: true });
        await page.evaluate(() => scrollTo(0, 0));
        await page.screenshot({ path: `${base}__full.png`, fullPage: true });
        page_.screenshots.push(`${base}__top.png`, `${base}__scrolled.png`, `${base}__full.png`);
      } catch (e) { loadFailures++; page_.errors.push({ w: vp.w, level: "FAIL", msg: "could not load: " + e.message.split("\n")[0] }); }
      await ctx.close();
    }
    for (const e of page_.errors) page_.findings.push({ w: e.w, level: e.level, check: "page-error", detail: e.msg, where: null });
    delete page_.errors;
    report.pages.push(page_);
  }
} finally { await browser.close(); }

// collapse the same finding seen at several widths into one line
const lines = [], counts = { FAIL: 0, WARN: 0 };
for (const p of report.pages) {
  const groups = new Map();
  for (const f of p.findings) { const k = `${f.level}|${f.check}|${f.detail}|${f.where}`; if (!groups.has(k)) groups.set(k, { ...f, widths: [] }); const g = groups.get(k); if (!g.widths.includes(f.w)) g.widths.push(f.w); }
  p.grouped = [...groups.values()].sort((a, b) => (a.level === b.level ? a.check.localeCompare(b.check) : a.level === "FAIL" ? -1 : 1));
  for (const g of p.grouped) counts[g.level]++;
  lines.push(`## ${p.url}`, "", p.grouped.length ? p.grouped.map(g => `- **${g.level}** ${g.check} @ ${g.widths.join("/")}px${g.scrolled ? " (scrolled)" : ""}: ${g.detail}${g.where ? ` — \`${g.where}\`` : ""}`).join("\n") : "- no findings", "");
}
const verdict = counts.FAIL || (strict && counts.WARN) ? "FAIL" : "PASS";
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({ ...report, counts, verdict }, null, 1));
fs.writeFileSync(path.join(out, "REPORT.md"), [`# visual-check: ${verdict} (${counts.FAIL} fail, ${counts.WARN} warn)`, "",
  `Widths ${VIEWPORTS.map(v => v.w).join(", ")}; screenshots per width: top, scrolled, full page. This check finds broken layout and legibility only.`,
  "Whether the design is good, on-brand and distinct is judged by looking at the screenshots (design handbook, review section).", "", ...lines].join("\n"));
console.log(`visual-check: ${verdict} — ${counts.FAIL} fail, ${counts.WARN} warn; ${report.pages.reduce((n, p) => n + p.screenshots.length, 0)} screenshots; ${path.join(out, "REPORT.md")}`);
process.exit(loadFailures === urls.length * VIEWPORTS.length ? 2 : verdict === "FAIL" ? 1 : 0);
