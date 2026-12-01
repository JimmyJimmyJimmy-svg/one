// G4 product facts (README "Gates"). Mechanical part of stage 6; an independent session then reads each statement about
// your product against its fact line in ONE_FACTS.md. Offer-specific rules come from pipeline.config.json. Usage: node one_facts_check.mjs <slug|dir|file>
// Writes verification/G4_one_facts.json with the list of One statements + their fact lines (the checker's worksheet).
import fs from "node:fs";
import path from "node:path";
import { loadPage, loadOneFacts, readerText, finish, SCREENSHOTS, CONFIG } from "./lib.mjs";

const pg = loadPage(process.argv[2]);
const d = pg.data, F = [], W = [];
const facts = loadOneFacts();
const items = readerText(d);
// "One" the product: capitalised word One / One's, not "One of", "One or", "One-", "One person/team/user..." at sentence start.
const NOT_PRODUCT = /\bOne (of|or|to|more|day|person|user|team|time|place|thing|click|step|seat|month|year|row|column|table|page|sheet|list|login|account|price|plan|bill|invoice|tool|app|location|warehouse)\b|\bOne-/g;
const mentionsOne = (t) => /\bOne('s)?\b/.test(t.replace(NOT_PRODUCT, ""));
const oneIdx = (() => { const c = d.kind === "comparison" ? d : d.comparison; const i = (c?.products || []).findIndex((p) => p.id === "one"); return i; })();
const prefix = d.kind === "comparison" ? "" : "comparison.";
const inOneCard = (p) => oneIdx >= 0 && p.startsWith(`${prefix}products[${oneIdx}]`);
const STATUS = CONFIG.forbiddenStatusWording.length ? new RegExp(`\\b(${CONFIG.forbiddenStatusWording.join("|")})\\b`, "i") : null;
const SOON = /\b(coming soon|planned|roadmap|soon|later this year|in the works|upcoming|we are working on|will be available|will soon)\b/i;
const SOON_OK = CONFIG.soonAllowed.length ? new RegExp(CONFIG.soonAllowed.join("|"), "i") : /(?!)/; // maintainer-approved "soon" topics
// One's rows in comparison tables (cells are statements about One even without the word "One")
const cmpObj = d.kind === "comparison" ? d : d.comparison;
const oneRowPrefixes = [];
(cmpObj?.tables || []).forEach((tb, ti) => (tb.rows || []).forEach((r, ri) => { if (r.product === "one") oneRowPrefixes.push(`${prefix}tables[${ti}].rows[${ri}]`); }));
const inOneTableRow = (p) => oneRowPrefixes.some((x) => p.startsWith(x));
// Page-level text that also describes how One was assessed: always on the checker's worksheet (no ref required)
const ALWAYS_SHEET = /^(meta\.description|hero\.sub|(comparison\.)?method|(comparison\.)?cannotTell|verdict\.text)$/;
const worksheet = [];
for (const it of items) {
  const t = it.text;
  const oneRefs = (it.refs || []).filter((r) => r.startsWith("one:"));
  const isOne = mentionsOne(t) || inOneCard(it.path) || it.path.startsWith("inOne") || it.path.startsWith("limits");
  if (SOON.test(t) && !SOON_OK.test(t)) {
    // "coming soon" is allowed only where the cited fact line itself says the maintainer stated it.
    const ok = oneRefs.some((r) => /maintainer/i.test(facts.get(r.slice(4))?.text || "") && SOON.test(facts.get(r.slice(4))?.text || ""));
    if (!ok) F.push(`${it.path}: "coming soon"-type wording outside the maintainer's list: "${t.slice(0, 90)}"`);
  }
  const NP = CONFIG.notPublishedFactId;
  if (NP && /^Not published yet/i.test(t) && !oneRefs.includes(`one:${NP}`)) F.push(`${it.path}: "Not published yet" must cite one:${NP} (refs: ${oneRefs.join(",") || "none"})`);
  // method / cannotTell / meta.description / verdict carry no refs field: they may name One; the checker reads them
  if (ALWAYS_SHEET.test(it.path)) { worksheet.push({ path: it.path, text: t, refs: oneRefs, fact_lines: oneRefs.map((r) => facts.get(r.slice(4))?.text || "MISSING"), note: "page-level text (no refs field): checker confirms it is true for One" });
    if (STATUS && STATUS.test(t) && mentionsOne(t)) F.push(`${it.path}: status wording not allowed for the product (config forbiddenStatusWording)`); continue; }
  if (!isOne && !inOneTableRow(it.path)) continue;
  if (/^meta\.|^hero\.h1|\.h2$|caption|[Ll]abel|^faq\[\d+\]\.q$|\.need$|\.situation$|\.name$/.test(it.path)) continue; // headings/titles: no claims
  if (!oneRefs.length) F.push(`${it.path}: statement about One with no one: ref: "${t.slice(0, 100)}"`);
  // Numbers and prices in a product statement: only the {pattern, factId} pairs in CONFIG.productNumberAllow.
  const money = t.match(/\$\s?\d[\d,.]*|\b\d+(\.\d+)?\s?%|\bper (user|seat|month)\b/gi) || [];
  for (const x of money) if (!CONFIG.productNumberAllow.some((al) => new RegExp(`^${al.pattern}$`).test(x.replace(/\s/g, "")) && oneRefs.includes(`one:${al.factId}`))) {
    if (mentionsOne(t) && !(it.refs || []).some((r) => r.startsWith("c:"))) F.push(`${it.path}: price/number "${x}" in a product statement (allowed only via config productNumberAllow)`);
  }
  if (STATUS && STATUS.test(t)) F.push(`${it.path}: status wording not allowed for the product: "${t.slice(0, 80)}"`);
  worksheet.push({ path: it.path, text: t, refs: oneRefs, fact_lines: oneRefs.map((r) => facts.get(r.slice(4))?.text || "MISSING") });
}
// screenshots: must exist, and be a populated/empty real capture named in a cited fact line's screen family
const shots = [];
const walk = (n, p) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach((v, i) => walk(v, `${p}[${i}]`));
  if (typeof n.file === "string" && /\.png$/.test(n.file)) shots.push({ path: p, file: n.file, alt: n.alt, refs: n.refs || [] });
  for (const [k, v] of Object.entries(n)) walk(v, p ? `${p}.${k}` : k); };
walk(d, "");
d.inOne?.forEach((x, i) => { if (shots.find((s) => s.path === `inOne[${i}].screenshot`)) shots.find((s) => s.path === `inOne[${i}].screenshot`).refs = x.refs; });
for (const s of shots) {
  if (!fs.existsSync(path.join(SCREENSHOTS, s.file))) { F.push(`${s.path}: screenshot ${s.file} not in the screenshots folder (ONE_SCREENSHOTS)`); continue; }
  if (/__(error|loading)__/.test(s.file)) F.push(`${s.path}: ${s.file} is an error/loading state capture`);
  if (/__dark\.png$/.test(s.file)) W.push(`${s.path}: dark capture; check the site's default theme`);
  const fam = s.file.split("__").slice(0, 2).join("__");
  const lines = s.refs.map((r) => facts.get(r.replace(/^one:/, ""))?.text || "");
  const famRoute = fam.split("__")[1];
  if (s.refs.length && !lines.some((l) => l.includes(fam) || l.includes(famRoute))) W.push(`${s.path}: ${s.file} not named in its cited fact lines (${s.refs.join(",")}); checker must confirm it shows the claim`);
  if (!s.alt || s.alt.length < 15) F.push(`${s.path}: alt text missing/too short`);
}
fs.mkdirSync(path.join(pg.dir, "verification"), { recursive: true });
fs.writeFileSync(path.join(pg.dir, "verification", "one_statements_worksheet.json"), JSON.stringify(worksheet, null, 1));
finish("G4_one_facts", pg.slug, F, W, { one_statements: worksheet.length, screenshots: shots.length }, pg.dir);
