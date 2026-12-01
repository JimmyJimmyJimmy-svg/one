// Shared helpers for the content gates (README.md "Gates"). Plain Node 20+, no dependencies except Playwright
// (only archive_source / recheck / link_check online). Every gate prints PASS/FAIL, exits 0/1, writes a JSON report.
//
// Where things live (all overridable, nothing is tied to one machine):
//   CONTENT_DIR      the content folder (pages, facts, page map). Default: $ONE_SITE_REPO/content when ONE_SITE_REPO is
//                    set (run-role sets it), else ./content under the current directory.
//   ONE_FACTS        the product facts sheet. Default: $CONTENT_DIR/ONE_FACTS.md
//   ONE_SCREENSHOTS  folder of product screenshots pages may use. Default: $CONTENT_DIR/screenshots
//   $CONTENT_DIR/pipeline.config.json  optional policy overrides (see config.example.json); merged over DEFAULTS.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const CONTENT = path.resolve(process.env.CONTENT_DIR || process.env.ONE_CONTENT_DIR || (process.env.ONE_SITE_REPO ? path.join(process.env.ONE_SITE_REPO, "content") : path.join(process.cwd(), "content")));
export const ONE_FACTS = process.env.ONE_FACTS || path.join(CONTENT, "ONE_FACTS.md");
export const SCREENSHOTS = process.env.ONE_SCREENSHOTS || path.join(CONTENT, "screenshots");

// Policy defaults. A fork changes these in $CONTENT_DIR/pipeline.config.json, not in code.
export const DEFAULTS = {
  ourProductId: "one",                 // product id of your own product in page JSON (isOurs: true)
  ownSiteHosts: [],                    // hosts of your own site, skipped by link_check --html
  // words that must never reach a reader (team-internal jargon, role names, rule ids). Regex source strings.
  internalWords: ["sub-?roots?", "binders?", "hodge", "B_(th|cx|leak)", "anti_binder", "F-CT-\\d+", "F-DRIFT-\\d+", "SA-\\d+", "SW-\\d+"],
  internalPhrases: ["content pipeline", "our pipeline", "agent team", "our agents"],
  // fact id that a "Not published yet" statement must cite (null = the rule is off)
  notPublishedFactId: null,
  // product statements may carry a number only when it matches one of these {pattern, factId} pairs
  productNumberAllow: [],
  // "coming soon" wording is allowed only for these topics (regex source), or when the cited fact line says "maintainer"
  soonAllowed: [],
  // status words that a pre-release product may not use about itself (regex source); [] = off
  forbiddenStatusWording: ["available now", "live now", "is live", "used by", "trusted by", "customers love", "rated"],
  // terms masked before the uniqueness comparison so a name swap still counts as a copy (audiences, categories)
  maskTerms: [],
  // never a source of a product fact (listicles, aggregators, AI answers)
  forbiddenSourceHosts: ["forbes.com", "pcmag.com", "techradar.com", "zapier.com", "nerdwallet.com", "investopedia.com",
    "cnet.com", "selecthub.com", "chatgpt.com", "perplexity.ai", "gemini.google.com", "wikipedia.org"],
  reviewHosts: ["g2.com", "capterra.com", "trustradius.com", "trustpilot.com", "getapp.com", "softwareadvice.com"],
  forumHosts: ["reddit.com", "news.ycombinator.com", "quora.com", "stackexchange.com", "stackoverflow.com"],
};
const cfgFile = path.join(CONTENT, "pipeline.config.json");
export const CONFIG = { ...DEFAULTS, ...(fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {}) };
const hostRe = (list) => new RegExp(`(^|\\.)(${list.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "(?!)"})$`, "i");

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const ws = (s) => String(s ?? "").replace(/[  -​ ]/g, " ").replace(/\s+/g, " ").trim();
// Quote matching: whitespace-normalized, typographic quotes/dashes folded, case kept.
export const fold = (s) => ws(s).replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―−]/g, "-");
export const words = (s) => ws(s).split(" ").filter((w) => /[A-Za-z0-9]/.test(w));

/** Resolve a page: argument is a slug or a path to page dir / json. Returns {slug, dir, file, kind, data}.
 *  Slugs: "free-crm" (landing), "salesforce-alternatives" (article), "for/<niche>/<solution>" (niche page:
 *  niches/<niche>/<solution>/niche.json), "for/<niche>" (niche hub: niches/<niche>/hub.json). */
const PAGE_FILES = ["article.json", "landing.json", "niche.json", "hub.json"];
export function loadPage(arg) {
  let file = null;
  if (fs.existsSync(arg) && fs.statSync(arg).isFile()) file = arg;
  else if (fs.existsSync(arg) && fs.statSync(arg).isDirectory()) file = PAGE_FILES.map((f) => path.join(arg, f)).find((f) => fs.existsSync(f));
  else {
    const raw = arg.replace(/^\/+/, "");
    const m = raw.match(/^for\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?$/);
    if (m) file = m[2] ? path.join(CONTENT, "niches", m[1], m[2], "niche.json") : path.join(CONTENT, "niches", m[1], "hub.json");
    else {
      const s = raw.replace(/\//g, "__");
      for (const [d, f] of [["articles", "article.json"], ["landings", "landing.json"]]) {
        const p = path.join(CONTENT, d, s, f);
        if (fs.existsSync(p)) { file = p; break; }
      }
    }
    if (file && !fs.existsSync(file)) file = null;
  }
  if (!file) throw new Error(`page not found: ${arg}`);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return { slug: data.meta?.slug, dir: path.dirname(file), file, kind: data.kind, data };
}

/** All pages (articles, landings, niche pages, niche hubs). Pages whose JSON does not parse are skipped with a warning. */
export function allPages({ includeHubs = true } = {}) {
  const out = [];
  const tryLoad = (p) => { try { out.push(loadPage(p)); } catch (e) { console.error(`WARN allPages: skip ${p}: ${e.message}`); } };
  for (const [d, f] of [["articles", "article.json"], ["landings", "landing.json"]]) {
    const base = path.join(CONTENT, d);
    if (!fs.existsSync(base)) continue;
    for (const s of fs.readdirSync(base)) { const p = path.join(base, s, f); if (fs.existsSync(p)) tryLoad(p); }
  }
  const nb = path.join(CONTENT, "niches");
  if (fs.existsSync(nb)) for (const n of fs.readdirSync(nb)) {
    const nd = path.join(nb, n); if (!fs.statSync(nd).isDirectory()) continue;
    if (includeHubs && fs.existsSync(path.join(nd, "hub.json"))) tryLoad(path.join(nd, "hub.json"));
    for (const s of fs.readdirSync(nd)) { const p = path.join(nd, s, "niche.json"); if (fs.existsSync(p)) tryLoad(p); }
  }
  return out;
}

/** True when the page dir's STATUS.jsonl has a PASS "handoff" line (stage 9, hand-off) not followed by a FAIL/REOPEN. */
export function handedOff(dir) {
  const f = path.join(dir, "STATUS.jsonl"); if (!fs.existsSync(f)) return false;
  let ok = false;
  for (const l of fs.readFileSync(f, "utf8").split("\n")) { try { const r = JSON.parse(l); if (/^handoff/.test(r.stage)) ok = r.status === "PASS"; } catch {} }
  return ok;
}

/** --self <slug> mode for cross-page gates: compare one page against handed-off pages only (parallel authors do not
 *  block each other on half-written drafts; the parent's binding run without --self compares everything). */
export function selfMode(argv) { const i = argv.indexOf("--self"); return i >= 0 ? argv[i + 1].replace(/^\/+/, "") : null; }

/** Claim-id page key: the page dir name; niche pages (niches/<niche>/<solution>/) use "<niche>-<solution>",
 *  hubs (niches/<niche>/) use "<niche>-hub", so two niche pages with the same solution never share an id prefix. */
export function claimKey(dir) {
  const d = path.resolve(dir), parts = d.split(path.sep), i = parts.lastIndexOf("niches");
  if (i >= 0 && parts.length === i + 3) return `${parts[i + 1]}-${parts[i + 2]}`;
  if (i >= 0 && parts.length === i + 2) return `${parts[i + 1]}-hub`;
  return path.basename(d);
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").map((l, i) => [l.trim(), i + 1]).filter(([l]) => l)
    .map(([l, n]) => { try { return JSON.parse(l); } catch (e) { return { __parse_error: `line ${n}: ${e.message}` }; } });
}
export const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

/** ONE_FACTS.md -> Map id -> {text, retracted, unknown}. Fact line = the markdown line(s) carrying `OF-...`. */
export function loadOneFacts(file = ONE_FACTS) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const m = new Map();
  for (let i = 0; i < lines.length; i++) {
    const ids = [...lines[i].matchAll(/`(OF-[a-z0-9-]+-\d{2})`/g)].map((x) => x[1]);
    if (!ids.length) continue;
    // continuation lines (indented, no new id) belong to the fact
    let text = lines[i];
    for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]) && !/`OF-/.test(lines[j]); j++) text += " " + lines[j].trim();
    for (const id of ids) if (!m.has(id)) m.set(id, { text: ws(text), retracted: /RETRACTED/.test(text), unknown: /\bUNKNOWN\b/.test(text) });
  }
  return m;
}

// Keys whose string values are never reader text (ids, paths, enums, dates rendered by the template).
const NON_TEXT = new Set(["refs", "id", "product", "pick", "slug", "canonicalPath", "url", "href", "file", "kind", "type",
  "tableId", "category", "keywords", "lastReviewed", "pricesChecked", "retrievedAt", "sourceType", "checkedOn", "status",
  "origin", "placement", "schema", "isOurs", "publish", "format", "alternativesTo", "disclosure", "howFreeWorks",
  "recordsLabelId", "date", "related", "internalLinks", "tone", "genericPath", "wave", "path", "solution"]);

/**
 * Walk reader text. Yields {path, text, refs} where refs are the refs of the nearest enclosing object that has `refs`.
 * `sources` is reader-visible only through `label`.
 */
export function readerText(data) {
  const out = [];
  const walk = (node, p, refs) => {
    if (node == null) return;
    if (typeof node === "string") { out.push({ path: p, text: node, refs }); return; }
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${p}[${i}]`, refs)); return; }
    if (typeof node !== "object") return;
    const own = Array.isArray(node.refs) ? node.refs : refs;
    for (const [k, v] of Object.entries(node)) {
      if (NON_TEXT.has(k)) continue;
      if (k === "sources" && typeof v === "object" && !Array.isArray(v)) {
        for (const [cid, s] of Object.entries(v)) out.push({ path: `${p ? p + "." : ""}sources[${cid}].label`, text: s.label ?? "", refs: [cid] });
        continue;
      }
      if (k === "changelog") { (v || []).forEach((c, i) => out.push({ path: `${p ? p + "." : ""}changelog[${i}].change`, text: c.change ?? "", refs: [] })); continue; }
      if (k === "meta") { for (const mk of ["title", "description", "h1"]) if (v?.[mk]) out.push({ path: `${p ? p + "." : ""}meta.${mk}`, text: v[mk], refs: [] }); continue; }
      walk(v, p ? `${p}.${k}` : k, own);
    }
  };
  walk(data, "", []);
  return out;
}

/** Every ref anywhere in the page, with location. */
export function allRefs(data) {
  const out = [];
  const walk = (node, p) => {
    if (node == null || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${p}[${i}]`)); return; }
    for (const [k, v] of Object.entries(node)) {
      if (k === "refs" && Array.isArray(v)) v.forEach((r) => out.push({ ref: r, path: p }));
      else if (k !== "sources") walk(v, p ? `${p}.${k}` : k);
    }
  };
  walk(data, "");
  return out;
}

/** The comparison part of a page: article itself, or landing.comparison (may be undefined). */
export const comparisonOf = (page) => (page.kind === "comparison" ? page.data : page.data.comparison); // landing, niche: .comparison; hub: undefined

/** used_in location label from a ref path (source log field `used_in`). */
export function usedInLabel(p, data) {
  let m;
  const cmp = data.kind === "comparison" ? "" : "comparison.";
  if ((m = p.match(new RegExp(`^${cmp.replace(".", "\\.")}tables\\[(\\d+)\\]\\.rows\\[(\\d+)\\]\\.cells\\.([^.]+)`)))) {
    const c = data.kind === "comparison" ? data : data.comparison;
    const t = c.tables[+m[1]]; return `table:${t.id}:${t.rows[+m[2]].product}:${m[3]}`;
  }
  if ((m = p.match(/products\[(\d+)\]/))) { const c = data.kind === "comparison" ? data : data.comparison; return `card:${c.products[+m[1]].id}`; }
  if ((m = p.match(/^faq\[(\d+)\]/))) return `faq:${+m[1] + 1}`;
  return `block:${p}`;
}

export function report(dir, name, obj) {
  const vdir = path.join(dir, "verification");
  fs.mkdirSync(vdir, { recursive: true });
  const f = path.join(vdir, `${name}.json`);
  fs.writeFileSync(f, JSON.stringify({ gate: name, at_utc: new Date().toISOString(), ...obj }, null, 1));
  return f;
}

export function finish(name, slug, fails, warns = [], extra = {}, dir = null) {
  for (const w of warns) console.log(`WARN ${name} ${slug}: ${w}`);
  for (const f of fails) console.log(`FAIL ${name} ${slug}: ${f}`);
  const res = fails.length ? `FAIL(${fails.length})` : "PASS";
  console.log(`${name} ${slug}: ${res}`);
  if (dir) report(dir, name, { slug, result: fails.length ? "FAIL" : "PASS", fails, warns, ...extra });
  process.exitCode = fails.length ? 1 : 0;
  return !fails.length;
}

export const REFERRAL_PARAMS = /[?&](ref|aff|affiliate|via|fpr|partner|partnerid|irclickid|clickid|gclid|fbclid|msclkid|utm_[a-z]+|referral|referrer|aff_id|affid|tap_a|tap_s|sscid)=/i;
// Listicles / comparison sites / AI answers are never a source of a product fact (README "Source rules").
export const FORBIDDEN_SOURCE_HOSTS = hostRe(CONFIG.forbiddenSourceHosts);
export const REVIEW_HOSTS = hostRe(CONFIG.reviewHosts);
export const FORUM_HOSTS = hostRe(CONFIG.forumHosts);
