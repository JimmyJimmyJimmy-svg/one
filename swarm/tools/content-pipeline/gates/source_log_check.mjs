// G2 source log (+ G5 independence with --verdicts). README "Claim log".
// Usage: node source_log_check.mjs <slug|page-dir> [--verdicts] [--writer <session-id>]...  (repeatable; run_all.sh passes the writers from STATUS.jsonl)
// Page dir may hold only sources.jsonl (research stage, before the page JSON exists).
import fs from "node:fs";
import path from "node:path";
import { allRefs, CONTENT, readJsonl, fold, sha256, finish, REFERRAL_PARAMS, FORBIDDEN_SOURCE_HOSTS, REVIEW_HOSTS, FORUM_HOSTS, claimKey } from "./lib.mjs";

const args = process.argv.slice(2);
const arg = args[0];
const verdicts = args.includes("--verdicts");
let g5skipped = 0;
// refs the page actually uses (G5 scope); null when no page JSON exists yet (then every row is checked)
let usedRefs = null;
const writers = new Set(args.flatMap((a, i) => (a === "--writer" && args[i + 1] ? [args[i + 1]] : [])));
let dir = arg;
if (!fs.existsSync(path.join(dir || "", "sources.jsonl"))) {
  const s = arg.replace(/^\/+/, "").replace(/\//g, "__");
  dir = ["articles", "landings"].map((d) => path.join(CONTENT, d, s)).find((d) => fs.existsSync(path.join(d, "sources.jsonl")));
}
if (!dir) { console.log(`FAIL G2 ${arg}: no sources.jsonl`); process.exit(1); }
const slug = claimKey(dir);
{ const pj = ["article.json", "landing.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (pj) usedRefs = new Set(allRefs(JSON.parse(fs.readFileSync(pj, "utf8"))).map((x) => x.ref)); }
const rows = readJsonl(path.join(dir, "sources.jsonl"));
const fails = [], warns = [];
const REQ = ["claim_id", "product", "claim", "value", "url", "retrieved_at", "quoted_text", "source_type", "shown_as_of", "archive", "researcher_session", "freshness_class", "used_in", "checker", "verdict_hint"];
const TYPES = ["official_pricing", "official_docs", "official_changelog", "official_other", "review_site", "forum"];
const CLASSES = ["price", "free_limit", "feature", "rating", "user_report", "promo"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const WINDOW_DAYS = { price: 31, free_limit: 31, feature: 92, rating: 92, user_report: 92, promo: 7 };
const seen = new Set();
const textCache = new Map();
const readText = (p) => { if (!textCache.has(p)) textCache.set(p, fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null); return textCache.get(p); };
const forumThreads = new Map(); // product -> Set(url)
let hidden = 0;

for (const r of rows) {
  if (r.__parse_error) { fails.push(`parse ${r.__parse_error}`); continue; }
  const id = r.claim_id || "(no id)";
  for (const k of REQ) if (!(k in r)) fails.push(`${id}: missing field ${k}`);
  if (seen.has(id)) fails.push(`${id}: duplicate claim_id`); seen.add(id);
  const parts = String(r.claim_id || "").split(":");
  if (parts.length !== 4 || parts[0] !== "c" || parts[1] !== slug || parts[2] !== r.product) fails.push(`${id}: claim_id must be c:${slug}:${r.product}:<key>`);
  if (r.product === "one") fails.push(`${id}: One claims use ONE_FACTS ids, not the source log`);
  if (!ISO.test(r.retrieved_at || "")) fails.push(`${id}: retrieved_at not UTC ISO`);
  if (!TYPES.includes(r.source_type)) fails.push(`${id}: bad source_type ${r.source_type}`);
  if (!CLASSES.includes(r.freshness_class)) fails.push(`${id}: bad freshness_class ${r.freshness_class}`);
  // promo (time-limited offer): rule "remove rather than show stale". A promo row must carry the
  // vendor's stated end (promo_ends: ISO date) or null + promo_ends_note; a past end date fails, and so does a page
  // that still uses a promo row whose checker verdict is older than 7 days (WINDOW_DAYS.promo, G5).
  if (r.freshness_class === "promo") {
    if (!("promo_ends" in r)) fails.push(`${id}: promo row needs promo_ends (ISO date, or null with promo_ends_note)`);
    else if (r.promo_ends === null) { if (!r.promo_ends_note) fails.push(`${id}: promo_ends null needs promo_ends_note`); }
    else if (!/^\d{4}-\d{2}-\d{2}/.test(r.promo_ends)) fails.push(`${id}: promo_ends not a date`);
    else if (Date.parse(r.promo_ends.slice(0, 10) + "T23:59:59Z") < Date.now() && (!usedRefs || usedRefs.has(id)) && !r.superseded_by)
      fails.push(`${id}: promo ended ${r.promo_ends}; remove it from the page (used in ${JSON.stringify(r.used_in)})`);
  }
  let host = "";
  try { const u = new URL(r.url); host = u.hostname.replace(/^www\./, ""); } catch { fails.push(`${id}: bad url`); }
  if (REFERRAL_PARAMS.test(r.url || "")) fails.push(`${id}: url has referral/tracking params`);
  if (FORBIDDEN_SOURCE_HOSTS.test(host)) fails.push(`${id}: forbidden source host ${host} (listicle / AI answer)`);
  if (REVIEW_HOSTS.test(host) && r.source_type !== "review_site") fails.push(`${id}: review host must be source_type review_site`);
  if (FORUM_HOSTS.test(host) && r.source_type !== "forum") fails.push(`${id}: forum host must be source_type forum`);
  if (r.source_type === "review_site") {
    if (!r.shown_as_of) fails.push(`${id}: review_site row without shown_as_of`);
    if (!/\d(\.\d)?/.test(r.quoted_text || "") || !/\d[\d,]*\s*(reviews|ratings)/i.test(r.quoted_text || "")) fails.push(`${id}: review_site quote must contain the rating and the review count`);
    if (r.freshness_class !== "rating") fails.push(`${id}: review_site row must be freshness_class rating`);
  }
  if (r.source_type === "forum") {
    if (r.freshness_class !== "user_report") fails.push(`${id}: forum row must be freshness_class user_report`);
    if (r.value != null) fails.push(`${id}: forum row may not feed a table cell (value must be null)`);
    if (!/^(some users|users on)/i.test(r.claim || "")) fails.push(`${id}: forum claim must start "Some users report" / "Users on <forum> report"`);
    if (!forumThreads.has(r.product + "|" + (r.claim_key || r.claim))) forumThreads.set(r.product + "|" + (r.claim_key || r.claim), new Set());
    forumThreads.get(r.product + "|" + (r.claim_key || r.claim)).add(r.url);
  }
  if (r.verdict_hint && r.verdict_hint !== "NOT_FOUND") fails.push(`${id}: verdict_hint must be null or NOT_FOUND`);
  if (r.verdict_hint === "NOT_FOUND" && !/^not stated/i.test(r.claim || "")) fails.push(`${id}: NOT_FOUND row claim must read "Not stated on <page>"`);
  // archive + quote
  const a = r.archive || {};
  const tp = a.text ? path.join(dir, a.text) : null;
  const txt = tp ? readText(tp) : null;
  if (!txt) fails.push(`${id}: archive text missing (${a.text})`);
  else {
    if (sha256(txt) !== a.sha256) fails.push(`${id}: archive sha256 does not match saved text`);
    if (!a.html || !fs.existsSync(path.join(dir, a.html))) warns.push(`${id}: archive html missing`);
    const q = fold(r.quoted_text || "");
    if (q.length < 8) fails.push(`${id}: quoted_text too short to be unambiguous`);
    else if (!fold(txt).includes(q)) {
      const all = readText(tp.replace(/page\.txt$/, "page_all.txt"));
      if (all && fold(all).includes(q)) { hidden++; r.__hidden = true; }
      else fails.push(`${id}: quoted_text not found verbatim in saved copy`);
    }
    if (r.value && r.verdict_hint !== "NOT_FOUND") {
      const nums = String(r.value).match(/\d[\d,]*(\.\d+)?/g) || [];
      for (const n of nums) if (!fold(r.quoted_text || "").replace(/,/g, "").includes(n.replace(/,/g, ""))) fails.push(`${id}: number ${n} in value not in quoted_text`);
    }
  }
  // G5 covers claims the page uses (stage 5: every referenced claim needs a PASS): superseded rows and rows G3
  // found unused (used_in = []) are skipped and counted.
  if (verdicts && (r.superseded_by || (usedRefs && !usedRefs.has(id)))) { g5skipped++; }
  else if (verdicts) {
    const c = r.checker;
    if (!c) fails.push(`${id}: G5 no checker verdict`);
    else {
      if (c.verdict !== "PASS") fails.push(`${id}: G5 verdict ${c.verdict}`);
      if (c.session === r.researcher_session) fails.push(`${id}: G5 checker session equals researcher session`);
      if (writers.has(c.session)) fails.push(`${id}: G5 checker session equals writer session`);
      const age = (Date.now() - Date.parse(c.checked_at)) / 864e5;
      if (!(age <= (WINDOW_DAYS[r.freshness_class] || 31))) fails.push(`${id}: G5 verdict older than ${WINDOW_DAYS[r.freshness_class]} days`);
    }
  }
}
for (const [k, urls] of forumThreads) if (urls.size < 2) fails.push(`forum claim "${k}" has ${urls.size} thread(s); need 2+ (different authors)`);
if (!rows.length) fails.push("sources.jsonl is empty");
if (g5skipped) warns.push(`G5: ${g5skipped} unused or superseded row(s) not required to have a PASS verdict`);
if (hidden) warns.push(`${hidden} quote(s) found only in collapsed/hidden page text (accepted; checker should confirm the section is reachable by a reader)`);
finish(verdicts ? "G2_G5_sources" : "G2_sources", slug, fails, warns, { rows: rows.length, hidden_text_quotes: hidden }, dir);
