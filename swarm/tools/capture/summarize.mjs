#!/usr/bin/env node
// Summarise a design-inventory run, offline: reads the capture log(s) and, if given, the route list, and reports
// what a reviewer needs before looking at images. Exit 1 when there are defects.
//   - missing shots: route x state x width x theme expected by the route list but absent or not "ok" in the log
//   - failed / skipped shots (with their reasons)
//   - horizontal overflow: overflow_px > 1 on the document, or main_overflow_px > 1 inside the scroll element
//   - mutating requests: any non-GET request during a shot (a route step that submits, sends or deletes is a
//     defect in the route list, because capture must be read-only)
// Usage: node summarize.mjs <capture.jsonl>... [--routes routes.json] [--widths 1440,768,390] [--themes light,dark]
//        [--json out.json]
import fs from "node:fs";

const a = process.argv.slice(2);
const opt = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
const logs = a.filter((x, i) => !x.startsWith("--") && !(i > 0 && a[i - 1].startsWith("--")));
if (!logs.length) { console.error("usage: summarize.mjs <capture.jsonl>... [--routes routes.json] [--json out.json]"); process.exit(2); }
const widths = opt("--widths", "1440,768,390").split(",").map(Number);
const themes = opt("--themes", "light,dark").split(",");

// last record per file wins (re-shoots append to the same log)
const last = new Map();
for (const f of logs) for (const l of fs.readFileSync(f, "utf8").split("\n")) {
  if (!l.trim()) continue;
  try { const r = JSON.parse(l); last.set(r.file, r); } catch { console.error(`WARN unparsable line in ${f}`); }
}
const recs = [...last.values()];
const out = { shots: recs.length, ok: 0, failed: [], skipped: [], overflow: [], mutating: [], missing: [] };
for (const r of recs) {
  if (r.status === "ok") out.ok++;
  else if (r.status === "failed") out.failed.push(`${r.file}: ${r.error ?? ""}`);
  else out.skipped.push(`${r.file}: ${r.note ?? ""}`);
  if ((r.overflow_px ?? 0) > 1 || (r.main_overflow_px ?? 0) > 1)
    out.overflow.push(`${r.file}: document +${r.overflow_px ?? 0}px, scroll element +${r.main_overflow_px ?? 0}px${r.main_wide ? ` (${r.main_wide.join("; ")})` : ""}`);
  if (r.mutating_requests?.length) out.mutating.push(`${r.file}: ${r.mutating_requests.join(", ")}`);
}
const routesFile = opt("--routes");
if (routesFile) {
  const { routes } = JSON.parse(fs.readFileSync(routesFile, "utf8"));
  for (const rt of routes) for (const st of rt.states) for (const w of widths) for (const t of themes) {
    const file = `${rt.app}__${rt.id}__${st}__${w}__${t}.png`;
    if (last.get(file)?.status !== "ok") out.missing.push(file);
  }
}
const sec = (title, list) => { if (list.length) { console.log(`\n${title} (${list.length})`); for (const x of list.slice(0, 50)) console.log(`  ${x}`); if (list.length > 50) console.log(`  ... ${list.length - 50} more`); } };
console.log(`shots ${out.shots}, ok ${out.ok}`);
sec("missing (expected by the route list, not captured ok)", out.missing);
sec("failed", out.failed); sec("skipped", out.skipped);
sec("horizontal overflow", out.overflow); sec("mutating requests (route list defect)", out.mutating);
if (opt("--json")) fs.writeFileSync(opt("--json"), JSON.stringify(out, null, 1));
const defects = out.missing.length + out.failed.length + out.overflow.length + out.mutating.length;
console.log(`\n${defects ? `DEFECTS ${defects}` : "PASS"}`);
process.exit(defects ? 1 : 0);
