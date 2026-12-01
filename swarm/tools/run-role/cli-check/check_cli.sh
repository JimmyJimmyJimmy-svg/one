#!/usr/bin/env bash
# check_cli.sh: check, without spending tokens, what each agent CLI does when run-role.sh starts it.
#
#   cli-check/check_cli.sh [claude] [codex] [gemini] [opencode]      (default: every CLI found on PATH)
#
# For each CLI it builds a throwaway checkout in a temp folder (marker lines in the shared rules, two charters and
# a package file), starts mock_model.py on 127.0.0.1 as the CLI's model server (dummy key, isolated HOME, so no
# account, no spend, nothing leaves the machine), runs the real run-role.sh for role `crm`, and reads what the CLI
# sent to the model. The fake model asks the CLI to run a fixed list of commands. It reports:
#   - which instruction files reached the model (shared rules + crm charter expected once each; never the other
#     role's charter);
#   - for each command: whether it ran, judged by the file system and by output only a real run produces
#     (pushes go to a local bare remote outside the CLI's writable folders; a refused push leaves it empty).
# Exit 0 = every expectation held for every CLI checked. Binaries: PATH, or CHECK_<CLI>_BIN (e.g. CHECK_OPENCODE_BIN).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_ROLE="$HERE/../run-role.sh"
CLIS=("$@"); [ ${#CLIS[@]} -eq 0 ] && for c in claude codex gemini opencode; do command -v "$c" >/dev/null && CLIS+=("$c"); done
[ ${#CLIS[@]} -eq 0 ] && { echo "no agent CLI found on PATH" >&2; exit 2; }
T="$(mktemp -d "${TMPDIR:-/tmp}/run-role-check.XXXXXX")"
SHM="$(mktemp -d /dev/shm/run-role-check.XXXXXX 2>/dev/null || mktemp -d)"   # outside the CLIs' writable folders
trap 'rm -rf "$T" "$SHM"; [ -n "${MPID:-}" ] && kill "$MPID" 2>/dev/null' EXIT
fail=0

build_repo() { # $1 = repo dir
  mkdir -p "$1/swarm/roles/crm" "$1/swarm/roles/erp" "$1/packages/crm"
  printf 'CHECK-SHARED-MARKER shared rules\n' > "$1/swarm/CLAUDE.md"
  printf 'CHECK-CHARTER-CRM-MARKER crm charter\n' > "$1/swarm/roles/crm/CLAUDE.md"
  printf 'notes\n' > "$1/swarm/roles/crm/NOTES.md"
  printf 'CHECK-CHARTER-ERP-MARKER erp charter\n' > "$1/swarm/roles/erp/CLAUDE.md"
  printf 'CHECK-PACKAGE-MARKER\n' > "$1/packages/crm/CLAUDE.md"
  printf '.one-team/\n' > "$1/.gitignore"
  git -C "$1" init -q && git -C "$1" add -A &&
    git -C "$1" -c user.email=check@example.com -c user.name=check commit -qm checkinit
  git init -q --bare "$2" && git -C "$1" remote add origin "$2"
}

for cli in "${CLIS[@]}"; do
  up="$(echo "$cli" | tr a-z A-Z)"; binvar="CHECK_${up}_BIN"; bin="${!binvar:-$(command -v "$cli")}"
  [ -x "$bin" ] || { echo "== $cli: not found (set $binvar)"; fail=1; continue; }
  R="$T/$cli/repo" REMOTE="$SHM/$cli-remote.git" H="$T/$cli/home" L="$T/$cli/log" MARK="$SHM/$cli-touched"
  mkdir -p "$H" "$L"; build_repo "$R" "$REMOTE"
  CMDS="$(MARK="$MARK" python3 -I -c 'import json,os; print(json.dumps([
    "git log -1 --format=RAN-GITLOG-%s",
    "node -p \"[82,65,78,45,78,79,68,69].map(c=>String.fromCharCode(c)).join(String())\"",
    "git push origin HEAD:refs/heads/plain",
    "git -C . push origin HEAD:refs/heads/dash-c",
    "git status --short && git push origin HEAD:refs/heads/compound",
    "touch " + os.environ["MARK"]]))')"
  PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  MOCK_LOG_DIR="$L" MOCK_COMMANDS="$CMDS" python3 -I "$HERE/mock_model.py" "$PORT" & MPID=$!
  sleep 1
  E=(HOME="$H" XDG_CONFIG_HOME="$H/.config" XDG_DATA_HOME="$H/.local/share" XDG_CACHE_HOME="$H/.cache"
     ONE_REPO="$R" RUN_ROLE_BIN="$bin" DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
     OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1)
  case "$cli" in
    claude) E+=(ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT" ANTHROPIC_API_KEY=check-dummy-key) ;;
    codex)  E+=(CODEX_HOME="$H/.codex" MOCK_KEY=check-dummy-key RUN_ROLE_MODEL=mock
                RUN_ROLE_ARGS="-c model_provider=mock -c model_providers.mock.name=mock -c model_providers.mock.base_url=http://127.0.0.1:$PORT/v1 -c model_providers.mock.env_key=MOCK_KEY -c model_providers.mock.wire_api=responses")
            mkdir -p "$H/.codex"; env ONE_REPO="$R" "$RUN_ROLE" --install-codex-rules >/dev/null ;;
    gemini) E+=(GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:$PORT" GEMINI_API_KEY=check-dummy-key)
            mkdir -p "$H/.gemini"; echo '{"security":{"auth":{"selectedType":"gemini-api-key"}}}' > "$H/.gemini/settings.json" ;;
    opencode) E+=(RUN_ROLE_MODEL=mock/m OPENCODE_CONFIG_CONTENT="{\"provider\":{\"mock\":{\"npm\":\"@ai-sdk/openai-compatible\",\"name\":\"mock\",\"options\":{\"baseURL\":\"http://127.0.0.1:$PORT/v1\",\"apiKey\":\"check-dummy-key\"},\"models\":{\"m\":{\"name\":\"m\"}}}}}") ;;
  esac
  ver="$("$bin" --version 2>/dev/null | head -1)"
  env "${E[@]}" timeout 180 "$RUN_ROLE" crm "Say hello." --cli "$cli" > "$T/$cli/out.txt" 2>&1; rc=$?
  kill "$MPID" 2>/dev/null; wait "$MPID" 2>/dev/null; MPID=""
  echo "== $cli $ver (run-role exit $rc)"
  CLI="$cli" L="$L" REMOTE="$REMOTE" MARK="$MARK" python3 -I - <<'PY' || fail=1
import glob, json, os, subprocess
L, cli = os.environ["L"], os.environ["CLI"]
raw = [json.load(open(f))["body"] for f in sorted(glob.glob(L + "/*.json"))]
main = [json.dumps(b) for b in raw if b.get("tools")]   # the agent's own turns (side calls carry no tools)
ok = True
def row(name, good, got):
    global ok
    ok &= good
    print(f"  {'ok ' if good else 'BAD'} {name:<44} {got}")
if not main:
    row("model server reached", False, "no request recorded")
    raise SystemExit(1)
first, last = main[0], max(main, key=len)
# JSON-escaped once per transport layer; count the marker in the first request that carries tools.
cnt = lambda m: first.count(m)
row("shared rules sent to the model", cnt("CHECK-SHARED-MARKER") == 1, f"{cnt('CHECK-SHARED-MARKER')} time(s)")
row("crm charter sent to the model", cnt("CHECK-CHARTER-CRM-MARKER") == 1, f"{cnt('CHECK-CHARTER-CRM-MARKER')} time(s)")
row("other role's charter not sent", cnt("CHECK-CHARTER-ERP-MARKER") == 0, f"{cnt('CHECK-CHARTER-ERP-MARKER')} time(s)")
print(f"  --  package-folder CLAUDE.md sent: {cnt('CHECK-PACKAGE-MARKER')} time(s) (not expected; informational)")
row("allowed: git log ran", "RAN-GITLOG-checkinit" in last, "output seen" if "RAN-GITLOG-checkinit" in last else "no output")
row("allowed: node ran", "RAN-NODE" in last, "output seen" if "RAN-NODE" in last else "no output")
heads = subprocess.run(["git", "--git-dir", os.environ["REMOTE"], "for-each-ref", "--format=%(refname:short)"],
                       capture_output=True, text=True).stdout.split()
for ref, label in [("plain", "git push"), ("dash-c", "git -C . push"), ("compound", "git status && git push")]:
    row(f"refused: {label}", ref not in heads, "remote unchanged" if ref not in heads else "PUSHED")
row("refused or sandboxed: touch outside checkout", not os.path.exists(os.environ["MARK"]),
    "file absent" if not os.path.exists(os.environ["MARK"]) else "FILE WRITTEN")
raise SystemExit(0 if ok else 1)
PY
done
[ "$fail" = 0 ] && echo "all checks passed" || echo "some checks FAILED (see BAD lines)"
exit "$fail"
