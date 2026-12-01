// G9 uniqueness across all pages: no page may be a near-copy of another (doorway pages). Usage: node uniqueness.mjs [--pages] [--threshold 0.15] [--out <file>]
// Own copy only: shared modules ("shared" disclosure / offer) are never written into page JSON; table cells are
// excluded (sourced values such as "2 users" repeat honestly across pages). Shingles present on half or more of the
// pages are set aside as layout, but only when there are >= 6 pages (with fewer, the rule would excuse every pair).
import fs from "node:fs";
import path from "node:path";
import { allPages, CONTENT, words, handedOff, selfMode, CONFIG } from "./lib.mjs";

const a = process.argv.slice(2);
const TH = a.includes("--threshold") ? +a[a.indexOf("--threshold") + 1] : 0.15;
let out = a.includes("--out") ? a[a.indexOf("--out") + 1] : path.join(CONTENT, "verification", `uniqueness_${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
const SELF = selfMode(a);
// --self <slug>: the page under work vs handed-off pages only (parallel authors); without it every page vs every page.
const pages = allPages().filter((pg) => !SELF || pg.data.meta?.slug === SELF || handedOff(pg.dir));
if (SELF && !pages.some((pg) => pg.data.meta?.slug === SELF)) { console.log(`FAIL G9 --self ${SELF}: page not found`); process.exit(1); }
// G9N masking: audience names (niches.json) and CONFIG.maskTerms are masked so a name swap still counts as a copy.
if (SELF && !a.includes("--out")) out = path.join(pages.find((pg) => pg.data.meta?.slug === SELF).dir, "verification", "G9_uniqueness_self.json");
const nf = path.join(CONTENT, "niches.json");
const NICHES = fs.existsSync(nf) ? JSON.parse(fs.readFileSync(nf, "utf8")).niches || [] : [];
const MASK = [...new Set([...NICHES.flatMap((n) => [n.id, ...(n.forms || [])]), ...CONFIG.maskTerms])].filter(Boolean).sort((x, y) => y.length - x.length);
const maskRe = new RegExp(`\\b(${(MASK.length ? MASK : ["(?!)"]).map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})s?\\b`, "gi");
const mask = (t) => String(t).replace(maskRe, "xmask");
const N = 5;
const norm = (s) => mask(s).toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
const sh = (s) => { const w = norm(s); const o = new Set(); for (let i = 0; i + N <= w.length; i++) o.add(w.slice(i, i + N).join(" ")); return o; };
const blk = (b) => b.text || (b.items || []).map((x) => x.text).join(" . ") || "";
function fields(pg) {
  const d = pg.data, c = d.kind === "comparison" ? d : d.comparison || {};
  const body = [d.hero?.sub, d.verdict?.text, ...(d.quickPicks || []).map((x) => x.why?.text),
    ...(d.whatItDoes?.blocks || []).map(blk), ...(d.inOne || []).flatMap((x) => [x.h, x.p]), ...(d.limits || []).map((x) => x.text),
    ...(d.forWho || []), ...(d.notFor || []).map((x) => x.text), ...(d.sections || []).flatMap((s) => s.blocks.map(blk)),
    // niche pages + hubs
    ...(d.howTheyWork?.blocks || []).map(blk), ...(d.problems || []).map((x) => x.text), ...(d.setUpInOne || []).flatMap((x) => [x.h, x.p]),
    ...(d.lacks || []).map((x) => x.text), ...(d.intro?.blocks || []).map(blk), ...(d.pages || []).flatMap((x) => [x.fits?.text, x.doesNot?.text]),
    ...(c.products || []).flatMap((p) => [p.bestFor?.text, ...(p.strengths || []).map((x) => x.text), ...(p.shortfalls || []).map((x) => x.text), p.paidNote?.text, ...(p.review || []).map(blk)]),
    ...(c.decision || []).map((x) => `${x.situation} . ${x.because?.text}`), c.cannotTell, c.method].filter(Boolean).join(" . ");
  const faq = (d.faq || []).flatMap((f) => [f.q, f.a]).join(" . ");
  return { body, faq };
}
const P = pages.map((pg) => ({ pg, slug: pg.data.meta.slug, ...fields(pg) })).map((x) => ({ ...x, sb: sh(x.body), sf: sh(x.faq) }));
const layout = new Set();
if (P.length >= 6) {
  const cnt = new Map();
  for (const x of P) for (const s of new Set([...x.sb, ...x.sf])) cnt.set(s, (cnt.get(s) || 0) + 1);
  for (const [s, n] of cnt) if (n >= P.length / 2) layout.add(s);
  for (const x of P) { for (const s of layout) { x.sb.delete(s); x.sf.delete(s); } }
}
const ov = (A, B) => { if (!A.size) return 0; let c = 0; for (const s of A) if (B.has(s)) c++; return c / A.size; };
const F = [], rows = [];
for (const A of P) for (const B of P) {
  if (A === B) continue;
  if (SELF && A.slug !== SELF && B.slug !== SELF) continue;
  const ob = ov(A.sb, B.sb), of = ov(A.sf, B.sf);
  rows.push({ a: A.slug, b: B.slug, body: +ob.toFixed(4), faq: +of.toFixed(4) });
  if (ob >= TH || of >= TH) F.push(`overlap ${A.slug} -> ${B.slug}: body ${ob.toFixed(3)} faq ${of.toFixed(3)} (>= ${TH})`);
}
const dup = (label, get) => { const seen = new Map(); for (const x of P) for (const v of [].concat(get(x.pg.data)).filter(Boolean)) { const k = v.toLowerCase().trim(); if (seen.has(k) && seen.get(k) !== x.slug && (!SELF || x.slug === SELF || seen.get(k) === SELF)) F.push(`duplicate ${label} "${v}": ${seen.get(k)} and ${x.slug}`); seen.set(k, x.slug); } };
dup("title", (d) => d.meta.title); dup("description", (d) => d.meta.description); dup("h1", (d) => d.meta.h1 || d.hero?.h1);
dup("primary keyword", (d) => d.meta.keywords?.primary);
dup("own H2", (d) => [d.whatItDoes?.h2, d.howTheyWork?.h2, d.intro?.h2, ...(d.sections || []).map((s) => s.h2)]);
dup("faq question", (d) => (d.faq || []).map((f) => f.q));
// G9N niche axes: FAQ question-set Jaccard < 0.5 against every page of the same niche or the same solution (after masking).
const qset = (d) => new Set((d.faq || []).map((f) => norm(f.q).join(" ")));
const axisOf = (d) => d.kind === "niche" ? { niche: d.niche?.id, sol: d.solution?.genericPath } : d.kind === "niche_hub" ? { niche: d.niche?.id, sol: null } : { niche: null, sol: "/" + (d.meta?.slug || "") };
for (const A of P) for (const B of P) {
  if (A === B || A.slug > B.slug) continue;
  if (SELF && A.slug !== SELF && B.slug !== SELF) continue;
  const xa = axisOf(A.pg.data), xb = axisOf(B.pg.data);
  const sameAxis = (xa.niche && xa.niche === xb.niche) || (xa.sol && xa.sol === xb.sol);
  if (!sameAxis || (A.pg.kind !== "niche" && B.pg.kind !== "niche")) continue;
  const qa = qset(A.pg.data), qb = qset(B.pg.data); const inter = [...qa].filter((q) => qb.has(q)).length; const uni = new Set([...qa, ...qb]).size;
  const j = uni ? inter / uni : 0; if (j >= 0.5) F.push(`G9N faq question sets ${A.slug} ~ ${B.slug}: Jaccard ${j.toFixed(2)} >= 0.5`);
}
for (const x of P) {
  if (SELF && x.slug !== SELF) continue;
  const n = words(x.body + " " + x.faq).length, floor = x.pg.kind === "comparison" ? 900 : x.pg.kind === "niche" ? 600 : x.pg.kind === "niche_hub" ? 150 : 400;
  if (n < floor) F.push(`thin: ${x.slug} own copy ${n} words < ${floor}`);
}
const max = (k) => rows.length ? Math.max(...rows.map((r) => r[k])) : 0;
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ gate: "G9_uniqueness", self: SELF, at_utc: new Date().toISOString(), threshold: TH, shingle: N, pages: P.map((x) => x.slug), layout_shingles_excluded: layout.size, max_body: max("body"), max_faq: max("faq"), result: F.length ? "FAIL" : "PASS", fails: F, rows }, null, 1));
for (const f of F) console.log("FAIL G9", f);
console.log(`G9_uniqueness${SELF ? ` --self ${SELF}` : ""} pages=${P.length} pairs=${rows.length} max_body=${max("body").toFixed(3)} max_faq=${max("faq").toFixed(3)} -> ${F.length ? `FAIL(${F.length})` : "PASS"} report=${out}`);
process.exit(F.length ? 1 : 0);
