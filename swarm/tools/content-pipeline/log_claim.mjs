// Append one claim row to <page-dir>/sources.jsonl, taking url / retrieved_at / archive from the archive's meta.json
// so they cannot be mistyped. The quote is checked against the saved text before the row is written.
// Usage:
//   node log_claim.mjs <page-dir> --archive <sha8> --product hubspot --key free-users \
//     --claim "HubSpot's free plan allows up to 2 users." --value "2 users" \
//     --quote "Free tools for up to 2 users" --type official_pricing --class free_limit [--not-found] [--shown-as-of YYYY-MM-DD]
//   --value may be omitted (null). --not-found marks a NOT_FOUND row (claim must start "Not stated on").
//   --quote-alt "<other verbatim form>" adds quoted_text_alt (vendor serves different text to browser vs plain request).
//   Session id: env ONE_SESSION (required). Claim ids: c:<page key>:<product>:<key>; page key = dir name, or <niche>-<solution> for niche pages.
import fs from "node:fs";
import path from "node:path";
import { fold, readJsonl, claimKey } from "./gates/lib.mjs";

const a = process.argv.slice(2);
const dir = a[0];
const opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
const sess = process.env.ONE_SESSION;
if (!sess) { console.error("set ONE_SESSION to your session id"); process.exit(2); }
const sha8 = opt("--archive"), product = opt("--product"), key = opt("--key");
if (!dir || !sha8 || !product || !key || !opt("--claim") || !opt("--quote") || !opt("--type") || !opt("--class")) {
  console.error("missing argument; see header"); process.exit(2);
}
const meta = JSON.parse(fs.readFileSync(path.join(dir, "archive", sha8, "meta.json"), "utf8"));
const txt = fs.readFileSync(path.join(dir, meta.archive.text), "utf8");
const allp = path.join(dir, "archive", sha8, "page_all.txt");
const q = opt("--quote");
const inVisible = fold(txt).includes(fold(q));
const inAll = !inVisible && fs.existsSync(allp) && fold(fs.readFileSync(allp, "utf8")).includes(fold(q));
if (!inVisible && !inAll) { console.error(`quote not found in archive ${sha8} (visible or hidden text): ${q}`); process.exit(1); }
const slug = claimKey(dir);
const claim_id = `c:${slug}:${product}:${key}`;
const file = path.join(dir, "sources.jsonl");
if (readJsonl(file).some((r) => r.claim_id === claim_id)) { console.error(`claim_id exists: ${claim_id}`); process.exit(1); }
const row = {
  claim_id, product, claim: opt("--claim"), value: opt("--value") ?? null, url: meta.final_url || meta.url,
  retrieved_at: meta.retrieved_at, quoted_text: q, source_type: opt("--type"), shown_as_of: opt("--shown-as-of") ?? null,
  archive: meta.archive, researcher_session: sess, freshness_class: opt("--class"), used_in: [], checker: null,
  verdict_hint: a.includes("--not-found") ? "NOT_FOUND" : null,
};
if (opt("--quote-alt")) row.quoted_text_alt = [opt("--quote-alt")]; // another verbatim form (browser vs plain-request copy)
if (row.url !== meta.url) row.requested_url = meta.url;
fs.appendFileSync(file, JSON.stringify(row) + "\n");
console.log(`ok ${claim_id}${inAll ? " (hidden-text quote)" : ""}`);
