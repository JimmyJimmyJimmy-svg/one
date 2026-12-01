// Stage 5 (independent citation checker) writes its verdicts back into the page's sources.jsonl `checker` field and
// keeps the full row in the append-only history verification/<slug-dir>/<UTC>.jsonl (claim log field `checker`).
// Usage: node apply_verdicts.mjs <page-dir> <verdicts.jsonl>
//   verdicts.jsonl rows: {claim_id, session, verdict: PASS|CHANGED|FAIL|UNREACHABLE, observed_quote, fresh_archive_sha256, note, checked_at?}
// Refuses: unknown claim ids; a session equal to the row's researcher_session; a missing session.
import fs from "node:fs";
import path from "node:path";
import { readJsonl, writeJsonl } from "./gates/lib.mjs";
const [dir, vf] = process.argv.slice(2);
if (!dir || !vf) { console.error("usage: apply_verdicts.mjs <page-dir> <verdicts.jsonl>"); process.exit(2); }
const sf = path.join(dir, "sources.jsonl");
const rows = readJsonl(sf), byId = new Map(rows.map((r) => [r.claim_id, r]));
const vs = readJsonl(vf), now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const errs = [];
for (const v of vs) {
  const r = byId.get(v.claim_id);
  if (!r) { errs.push(`unknown claim ${v.claim_id}`); continue; }
  if (!v.session) { errs.push(`${v.claim_id}: no session`); continue; }
  if (v.session === r.researcher_session) { errs.push(`${v.claim_id}: checker session equals researcher session`); continue; }
  if (!["PASS", "CHANGED", "FAIL", "UNREACHABLE"].includes(v.verdict)) { errs.push(`${v.claim_id}: bad verdict ${v.verdict}`); continue; }
  r.checker = { session: v.session, checked_at: v.checked_at || now, verdict: v.verdict, observed_quote: v.observed_quote ?? null, fresh_archive_sha256: v.fresh_archive_sha256 ?? null, note: v.note ?? "" };
}
if (errs.length) { for (const e of errs) console.log("REFUSED", e); process.exit(1); }
writeJsonl(sf, rows);
const hist = path.join(dir, "verification", path.basename(dir));
fs.mkdirSync(hist, { recursive: true });
const hf = path.join(hist, `${now.replace(/[-:]/g, "")}.jsonl`);
fs.appendFileSync(hf, vs.map((v) => JSON.stringify({ ...v, checked_at: v.checked_at || now })).join("\n") + "\n");
const tally = vs.reduce((a, v) => ((a[v.verdict] = (a[v.verdict] || 0) + 1), a), {});
console.log(`applied ${vs.length} verdicts ${JSON.stringify(tally)} -> ${sf}; history ${hf}`);
