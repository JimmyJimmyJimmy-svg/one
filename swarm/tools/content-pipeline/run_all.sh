#!/usr/bin/env bash
# Run the offline content gates on one page: G2 (claim log), G1 (shape), G3 (refs), G4 (product facts), G6 (numbers),
# G7 (vocabulary); then the cross-page gates G9 (uniqueness) and G17 (same vendor fact, same answer).
# Usage: run_all.sh <slug|page-dir> [--verdicts] [--self]   (content folder: CONTENT_DIR, else $ONE_SITE_REPO/content, else ./content)
#   <slug>: a landing or article dir name under $CONTENT_DIR/{landings,articles}/, or for/<audience>[/<solution>]
#   --verdicts adds G5 (every used claim has an independent checker's PASS; no checker session may be one of the
#              sessions recorded in the page's STATUS.jsonl: each line's session_id is the session that wrote that line, and
#              the checker never writes there)
#   --self     G9/G17 compare this page only with pages already handed off (authors working in parallel);
#              the coordinator's run without --self is the binding one
# Online and rendered-page gates (G10 links, G13 schema, G7 --html) run on your site preview; see README.md.
set -u
G="$(cd "$(dirname "$0")" && pwd)/gates"
s="${1:-}"; [ -n "$s" ] || { echo "usage: run_all.sh <slug|page-dir> [--verdicts] [--self]"; exit 2; }; shift
SELF=""; PASS_ARGS=()
for a in "$@"; do case "$a" in --self) SELF="--self $s";; *) PASS_ARGS+=("$a");; esac; done
dir=$(node -e 'import(process.argv[1]).then(m=>{try{const p=m.loadPage(process.argv[2]);console.log(p.dir+"\t"+p.kind+"\t"+p.slug)}catch(e){console.log("")}})' "$G/lib.mjs" "$s")
pdir="$(echo "$dir" | cut -f1)"; slug="$(echo "$dir" | cut -f3)"
if [ -z "$pdir" ]; then echo "run_all $s: page not found under ${CONTENT_DIR:-./content}"; exit 1; fi
[ -n "$SELF" ] && SELF="--self $slug"
rc=0
if [ -f "$pdir/sources.jsonl" ]; then
  WR=()   # with --verdicts, the page's writer sessions (STATUS.jsonl) may not be the checker of any claim
  if printf '%s\n' ${PASS_ARGS[@]+"${PASS_ARGS[@]}"} | grep -qx -- --verdicts && [ -f "$pdir/STATUS.jsonl" ]; then
    for w in $(python3 -I -c 'import json,sys
for l in open(sys.argv[1]):
    try: d=json.loads(l)
    except Exception: continue
    if d.get("session_id"): print(d["session_id"])' "$pdir/STATUS.jsonl" | sort -u); do WR+=(--writer "$w"); done
  fi
  node "$G/source_log_check.mjs" "$pdir" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"} ${WR[@]+"${WR[@]}"} || rc=1
else echo "G2_sources $s: no sources.jsonl (page without vendor claims: not applicable)"; fi
for g in validate_data refs_check one_facts_check numbers_gate vocab_gate; do node "$G/$g.mjs" "$pdir" || rc=1; done
node "$G/uniqueness.mjs" $SELF || rc=1
node "$G/cross_page_facts.mjs" $SELF || rc=1
echo "run_all $s: $([ $rc = 0 ] && echo PASS || echo FAIL)"
exit $rc
