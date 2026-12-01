// G3 refs: every ref resolves (c: -> sources.jsonl row, one: -> ONE_FACTS id, not RETRACTED/UNKNOWN);
// page `sources` map matches the log; writes `used_in` back into sources.jsonl; unused rows are warnings.
// Usage: node refs_check.mjs <slug|dir|file> [--no-write]
import path from "node:path";
import { loadPage, readJsonl, writeJsonl, loadOneFacts, allRefs, usedInLabel, comparisonOf, finish } from "./lib.mjs";

const pg = loadPage(process.argv[2]);
const noWrite = process.argv.includes("--no-write");
const d = pg.data, F = [], W = [];
const logFile = path.join(pg.dir, "sources.jsonl");
const rows = readJsonl(logFile);
const byId = new Map(rows.map((r) => [r.claim_id, r]));
const facts = loadOneFacts();
const used = new Map();
for (const { ref, path: p } of allRefs(d)) {
  if (ref.startsWith("one:")) {
    const f = facts.get(ref.slice(4));
    if (!f) F.push(`${p}: ${ref} not in ONE_FACTS.md`);
    else if (f.retracted) F.push(`${p}: ${ref} is RETRACTED`);
    else if (f.unknown) F.push(`${p}: ${ref} is UNKNOWN (may not be stated either way)`);
  } else if (ref.startsWith("c:")) {
    const r = byId.get(ref);
    if (!r) { F.push(`${p}: ${ref} has no source-log row`); continue; }
    if (r.superseded_by) F.push(`${p}: ${ref} is superseded by ${r.superseded_by}`);
    if (!used.has(ref)) used.set(ref, new Set());
    used.get(ref).add(usedInLabel(p, d));
  } else F.push(`${p}: malformed ref ${ref}`);
}
// sources map (published subset) must list exactly the used c: refs, with matching url and date
const cmp = comparisonOf(pg) || {};
const src = cmp.sources || d.sources || {};
for (const id of used.keys()) {
  const s = src[id], r = byId.get(id);
  if (!s) F.push(`sources map lacks ${id}`);
  else {
    if (s.url !== r.url) F.push(`sources[${id}].url differs from log`);
    if (s.retrievedAt !== r.retrieved_at) F.push(`sources[${id}].retrievedAt differs from log`);
    if (s.product !== r.product) F.push(`sources[${id}].product differs from log`);
    if (s.sourceType !== r.source_type) F.push(`sources[${id}].sourceType differs from log`);
  }
}
for (const id of Object.keys(src)) if (!used.has(id)) F.push(`sources map lists unused ${id}`);
// a cell's/claim's product must match the row it sits in (no HubSpot quote in Zoho's row)
for (const t of cmp.tables || []) for (const row of t.rows || []) for (const [col, c] of Object.entries(row.cells || {}))
  for (const ref of c.refs || []) if (ref.startsWith("c:") && byId.get(ref) && byId.get(ref).product !== row.product && row.product !== "spreadsheet")
    F.push(`table ${t.id} ${row.product}.${col}: ref ${ref} is about ${byId.get(ref).product}`);
(cmp.products || []).forEach((p) => {
  for (const k of ["bestFor", "paidNote"]) for (const ref of p[k]?.refs || []) if (ref.startsWith("c:") && byId.get(ref) && byId.get(ref).product !== p.id) W.push(`card ${p.id}.${k}: ref ${ref} is about ${byId.get(ref).product}`);
});
const unused = rows.filter((r) => r.claim_id && !used.has(r.claim_id) && !r.superseded_by).map((r) => r.claim_id);
if (unused.length) W.push(`${unused.length} log rows unused: ${unused.slice(0, 12).join(", ")}${unused.length > 12 ? " ..." : ""}`);
if (!noWrite && rows.length) {
  for (const r of rows) if (r.claim_id) r.used_in = [...(used.get(r.claim_id) || [])].sort();
  writeJsonl(logFile, rows);
}
finish("G3_refs", pg.slug, F, W, { refs_c: used.size, unused: unused.length }, pg.dir);
