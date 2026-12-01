// G7 vocabulary (README "Gates"): no team-internal words, no marketing filler, no bare superlatives. Scans reader text of the page JSON, or a rendered
// HTML file (visible text + meta + og:* + alt + JSON-LD; non-JSON-LD scripts stripped). Usage:
//   node vocab_gate.mjs <slug|dir|file.json>      node vocab_gate.mjs --html <file.html> [--slug s]
import fs from "node:fs";
import { loadPage, readerText, finish, CONFIG } from "./lib.mjs";

// Internal words come from CONFIG.internalWords (pipeline.config.json); they are the team's own jargon.
const INTERNAL = new RegExp(`\\b(${CONFIG.internalWords.join("|") || "(?!)"})\\b`, "i");
const MARKETING = /\b(elevate[sd]?|unlock(s|ing)?|seamless(ly)?|revolutioni[sz]e[sd]?|leverag(e|es|ing)|cutting-edge|game-?changer|guarantee[sd]?|supercharge|effortless(ly)?|robust|best-in-class|world-class|next-gen(eration)?|empower(s|ing)?|skyrocket|blazing)\b/i;
const SUPERLATIVE = /\b(best|top-rated|#1|number one|leading|ultimate|unmatched|unbeatable|most powerful|industry-leading|easiest|cheapest|fastest)\b/i;
// "pipeline" alone is CRM language (sales pipeline), so only team-process phrases are listed (CONFIG.internalPhrases).
const INTERNAL_PHRASES = new RegExp(`\\b(${CONFIG.internalPhrases.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "(?!)"})\\b`, "i");
const BEST_OK = /\b(best (for|fit|suited|if|when)|is best\b|works best|best free [a-z ]+(software|apps?|tools?|crms?|options?)|best [a-z]+ alternatives?)\b/gi;
const canonicalOk = (t) => t.replace(/\bcanonical(Path)?\b/g, ""); // never in reader text anyway

let items = [], slug = "", dir = null, pageData = null;
const a = process.argv.slice(2);
if (a[0] === "--html") {
  const html = fs.readFileSync(a[1], "utf8");
  slug = a.includes("--slug") ? a[a.indexOf("--slug") + 1] : a[1];
  const ld = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const metas = [...html.matchAll(/<meta[^>]+(name|property)="(description|og:[^"]+|twitter:[^"]+)"[^>]*content="([^"]*)"/gi)].map((m) => m[3]);
  const alts = [...html.matchAll(/\balt="([^"]*)"/gi)].map((m) => m[1]);
  const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || [, ""])[1];
  const vis = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ");
  items = [{ path: "title", text: title }, ...metas.map((t) => ({ path: "meta", text: t })), ...alts.map((t) => ({ path: "alt", text: t })), ...ld.map((t) => ({ path: "jsonld", text: t })), { path: "visible", text: vis }];
} else {
  const pg = loadPage(a[0]); slug = pg.slug; dir = pg.dir; pageData = pg.data;
  items = readerText(pg.data);
  for (const k of ["slug", "canonicalPath"]) items.push({ path: `meta.${k}`, text: (pg.data.meta?.[k] || "").replace(/[-/]/g, " ") });
}
const F = [], W = [];
for (const it of items) {
  const t = canonicalOk(it.text);
  let m;
  if ((m = t.match(INTERNAL)) || (m = t.match(INTERNAL_PHRASES))) {
    // source labels quote the vendor's own page names; never flagged
    if (!/\.sources\[/.test(it.path)) F.push(`${it.path}: internal word "${m[0]}": "${t.slice(Math.max(0, m.index - 40), m.index + 50)}"`);
  }
  if ((m = t.match(MARKETING))) F.push(`${it.path}: marketing word "${m[0]}": "${t.slice(Math.max(0, m.index - 40), m.index + 50)}"`);
  const stripped = t.replace(BEST_OK, "");
  if ((m = stripped.match(SUPERLATIVE))) {
    const titleLike = /^(meta\.(title|h1)|hero\.h1|title)$/.test(it.path) && /^best free .+ software/i.test(t);
    if (!titleLike && !/\.sources\[/.test(it.path)) F.push(`${it.path}: superlative "${m[0]}" without the "best for <need>" form: "${stripped.slice(Math.max(0, m.index - 40), m.index + 50)}"`);
  }
  if (/\bfree trial\b/i.test(t) && /\bfree plan\b/i.test(t) === false && /isOurs/.test(it.path)) W.push(`${it.path}: trial wording`);
}
if (pageData) {
  const c = pageData.kind === "comparison" ? pageData : pageData.comparison;
  if (c && pageData.kind === "comparison" && pageData.disclosure !== "shared") F.push("disclosure missing (must be \"shared\", rendered above the first table)");
  if (c && pageData.kind === "landing" && c.disclosure !== "shared") F.push("comparison block without disclosure \"shared\" above its first table");
}
finish("G7_vocab", slug, F, W, { scanned: items.length }, dir);
