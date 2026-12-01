#!/usr/bin/env bash
# run_tests.sh — local tests on synthetic data (no root, no network, stand-ins for Claude Code and the other harnesses).
# Needs Python 3.11+, Node 22, git, and `(cd payload/box-mcp && npm ci)` once.
set -uo pipefail
cd "$(dirname "$0")/.."
[[ -d payload/box-mcp/node_modules ]] || { echo "run: (cd payload/box-mcp && npm ci)"; exit 2; }
rc=0
for t in tests/hardening_test.py tests/e2e_local.py tests/harness_test.py tests/harness_realcli_test.py; do  # the last skips tools not installed
  echo "=== $t"
  python3 -B "$t" || rc=1
done
echo; [[ $rc == 0 ]] && echo "ALL TEST FILES PASSED" || echo "SOME TESTS FAILED"
exit $rc
