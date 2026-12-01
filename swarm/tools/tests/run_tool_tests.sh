#!/usr/bin/env bash
# Offline tests for wake-gate/, devslot/devslot.sh, devslot/watchdog.sh and run-role/ (dry runs) (F-CT-15: each check is shown to fail on
# the bad case it guards). Synthetic data only, under a fresh temp folder; no browser, no network beyond 127.0.0.1.
# Needs bash, python3, flock (Linux). Usage: swarm/tools/tests/run_tool_tests.sh   (exit 0 = all ok)
set -u
TOOLS="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/one_tool_tests.XXXXXX")"
trap 'pkill -f "$T/" 2>/dev/null; rm -rf "$T"' EXIT
bad=0
ok() { if [ "${1}" = "${2}" ]; then echo "ok   ${3}"; else echo "BAD  ${3} (expected ${1}, got ${2})"; bad=$((bad + 1)); fi; }

# ---------------------------------------------------------------- wake gate
WG="$TOOLS/wake-gate/wake_gate.sh"
setup() {   # fresh repo with roles core, reviewer, coordinator
  R="$T/repo_$1"; mkdir -p "$R/swarm/roles/"{core,reviewer,coordinator} "$R/.one-team/walls"; W="$R/.one-team"
}
hand() {    # hand <from> <to> <name> [extra json]: a PENDING handoff, 10 minutes old
  mkdir -p "$W/walls/${1}-to-${2}"; local f="$W/walls/${1}-to-${2}/${3}.json"
  echo "{\"id\":\"${1}-to-${2}::${3}\",\"from\":\"${1}\",\"to\":\"${2}\",\"type\":\"request\",\"status\":\"PENDING\",\"created_at\":\"2026-01-01T00:00:00Z\",\"payload\":{}${4:-}}" > "$f"
  touch -d '10 minutes ago' "$f"
}
gate() {    # run one pass for real and wait for the dispatched runs to end
  env ONE_REPO="$R" WAKE_SETTLE_MIN=0 WAKE_DISPATCH='echo "$TASK" > "$ONE_WORK/task_$ROLE.txt"; cp "$WAKE_LIST" "$ONE_WORK/list_$ROLE.txt"' "$@" "$WG" >/dev/null
  for _ in $(seq 50); do ls "$W/wake-gate/pids/"*.pid >/dev/null 2>&1 || break; sleep 0.1; done
}
wakes() { grep -c "\"role\":\"$1\",\"event\":\"wake\"" "$W/wake-gate/ledger.jsonl" 2>/dev/null || true; }

# M1: a JSON with source/target (another tool's task file) never wakes a role
setup m1; mkdir -p "$W/walls/x-to-core"
echo '{"id":"t1","source":"coordinator","target":"core","task":"x"}' > "$W/walls/x-to-core/r_x.c1-abcd.core.json"
touch -d '10 minutes ago' "$W/walls/x-to-core/r_x.c1-abcd.core.json"
gate; ok 0 "$(wakes core)" "M1 source/target file does not wake the role"
hand coordinator core h1 ',"target":"core"'; gate; ok 0 "$(wakes core)" "M1 a file with target and to is skipped too"

# M2a: every waiting path reaches the role (list file), not only the last five
setup m2a; for i in 1 2 3 4 5 6 7; do hand coordinator core "REQ$i"; done
gate; ok 7 "$(grep -c . "$W/list_core.txt")" "M2 all 7 waiting handoffs are in the list file"
ok 1 "$(grep -c 'REQ1' "$W/list_core.txt")" "M2 the oldest handoff (REQ1) is passed"
# m4: the task text defers to the charter, it does not demand a handoff
ok 1 "$(grep -c 'reply as your charter says' "$W/task_core.txt")" "m4 task says: reply as your charter says"
ok 0 "$(grep -c 'handoff file back' "$W/task_core.txt")" "m4 task no longer demands a handoff reply"

# M2b: a run that ends without answering is re-woken after the backoff, then reported after WAKE_MAX_TRIES
setup m2b; hand coordinator core h1
gate; ok 1 "$(wakes core)" "M2 first wake"
gate WAKE_RETRY_MIN=60; ok 1 "$(wakes core)" "M2 backoff: no re-wake before WAKE_RETRY_MIN"
gate WAKE_RETRY_MIN=0 WAKE_MAX_TRIES=2; ok 2 "$(wakes core)" "M2 unanswered after a run: re-woken (old gate: never)"
gate WAKE_RETRY_MIN=0 WAKE_MAX_TRIES=2; ok 2 "$(wakes core)" "M2 cap: not woken a third time"
ok 1 "$(ls "$W/walls/wake-gate-to-maintainer/"*_core_UNANSWERED.json 2>/dev/null | grep -c .)" "M2 cap: one notice to the maintainer"
gate WAKE_RETRY_MIN=0 WAKE_MAX_TRIES=2; ok 1 "$(ls "$W/walls/wake-gate-to-maintainer/"*_UNANSWERED.json | grep -c .)" "M2 cap: notice not repeated"
python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$(ls "$W/walls/wake-gate-to-maintainer/"*_UNANSWERED.json)" 2>/dev/null; ok 0 $? "M2 notice is valid JSON"

# M2c: answered handoffs are not woken: a reply naming it, a reviewer RESULT.json naming it (status edits do not count)
setup m2c; hand coordinator core h1; hand coordinator core h2; hand coordinator reviewer rq1
mkdir -p "$W/walls/core-to-coordinator"; echo '{"from":"core","to":"coordinator","type":"result","status":"COMPLETED","payload":{"in_reply_to":"h1.json"}}' > "$W/walls/core-to-coordinator/a.json"
python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["status"]="IN_PROGRESS"; json.dump(d,open(p,"w"))' "$W/walls/coordinator-to-core/h2.json"; touch -d '10 minutes ago' "$W/walls/coordinator-to-core/h2.json"
mkdir -p "$W/reviews/2026-01-01T00-00Z_x"; echo '{"from":"reviewer","to":"coordinator","type":"result","status":"COMPLETED","payload":{"in_reply_to":"rq1.json"}}' > "$W/reviews/2026-01-01T00-00Z_x/RESULT.json"
touch -d '20 minutes ago' "$W/reviews/2026-01-01T00-00Z_x/RESULT.json"   # older than rq1: must not count as its answer
gate WAKE_ROLES=reviewer; ok 1 "$(wakes reviewer)" "M2 a RESULT.json written before the request does not answer it"
setup m2c2; hand coordinator reviewer rq1; mkdir -p "$W/reviews/r1"
echo '{"from":"reviewer","to":"coordinator","type":"result","status":"COMPLETED","payload":{"in_reply_to":"rq1.json"}}' > "$W/reviews/r1/RESULT.json"
gate WAKE_ROLES=reviewer; ok 0 "$(wakes reviewer)" "M2 reviewer answered by RESULT.json: not woken"
setup m2c3; hand coordinator core h1; hand coordinator core h2
mkdir -p "$W/walls/core-to-coordinator"; echo '{"payload":{"in_reply_to":"h1.json"}}' > "$W/walls/core-to-coordinator/a.json"
python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["status"]="ACCEPTED"; json.dump(d,open(p,"w"))' "$W/walls/coordinator-to-core/h2.json"; touch -d '10 minutes ago' "$W/walls/coordinator-to-core/h2.json"
gate WAKE_ROLES=core; ok 1 "$(wakes core)" "B1/M2 answered by reply: not woken; status edit (ACCEPTED, then crash) does not hide h2"
ok 1 "$(grep -c 'h2.json' "$W/list_core.txt")" "B1/M2 only the unanswered h2 is listed"
# B1: results wake their addressee (the coordinator for a role's final result, a role for a reply it waits for)
setup b1; hand crm coordinator fin ',"type":"result"'; hand integrations crm rep ',"type":"result"'; hand maintainer coordinator ans ',"type":"result"'
mkdir -p "$R/swarm/roles/crm"
gate WAKE_ROLES="coordinator crm"; ok 1 "$(wakes coordinator)" "B1 a result to the coordinator wakes it"
ok 2 "$(grep -c 'fin.json\|ans.json' "$W/list_coordinator.txt")" "B1 the maintainer's answer and crm's final result are both listed"
ok 1 "$(wakes crm)" "B1 a reply crm waits for (result) wakes crm"
setup b1ack; hand crm coordinator fin ',"type":"result"'; hand crm coordinator note ',"type":"ack"'
mkdir -p "$W/walls/coordinator-to-crm"; echo '{"type":"ack","payload":{"in_reply_to":["fin.json"]}}' > "$W/walls/coordinator-to-crm/k.json"
gate WAKE_ROLES=coordinator; ok 0 "$(wakes coordinator)" "B1 an ack naming the result closes it; an ack never wakes"
# N3: only payload.in_reply_to answers; a mention elsewhere (evidence) does not
setup n3; hand coordinator core BUILD1
mkdir -p "$W/walls/core-to-crm"; echo '{"type":"request","payload":{"evidence":["see BUILD1.json"]}}' > "$W/walls/core-to-crm/x.json"
gate WAKE_ROLES=core; ok 1 "$(wakes core)" "N3 a mention outside in_reply_to does not answer"
# D2: whole names only: a reply naming BUILD1_V2 does not answer BUILD1
setup d2; hand coordinator core BUILD1
mkdir -p "$W/walls/core-to-coordinator"; echo '{"type":"result","payload":{"in_reply_to":"BUILD1_V2.json"}}' > "$W/walls/core-to-coordinator/v2.json"
gate WAKE_ROLES=core; ok 1 "$(wakes core)" "D2 a reply naming BUILD1_V2 does not answer BUILD1"
# N1: --list-open lists exactly the unanswered handoffs (answered and ack files are not open), and wakes nobody
setup n1; hand coordinator core open1; hand coordinator core done1; hand core coordinator ackme ',"type":"ack"'
mkdir -p "$W/walls/core-to-coordinator"; echo '{"type":"result","payload":{"in_reply_to":["done1.json"]}}' > "$W/walls/core-to-coordinator/r.json"
touch -d '5 minutes ago' "$W/walls/core-to-coordinator/r.json"
lo=$(env ONE_REPO="$R" "$WG" --list-open)
ok "walls/coordinator-to-core/open1.json walls/core-to-coordinator/r.json" "$(echo $lo | tr ' ' '\n' | sort | tr '\n' ' ' | sed 's/ $//')" "N1 --list-open: open1 and the unanswered result r, not done1 or the ack"
ok 0 "$(wakes core)" "N1 --list-open wakes nobody"
# coordinator wakes for a review result it has not answered
setup m2d; mkdir -p "$W/reviews/r9"; echo '{"from":"reviewer","to":"coordinator","type":"result","status":"COMPLETED"}' > "$W/reviews/r9/RESULT.json"
touch -d '10 minutes ago' "$W/reviews/r9/RESULT.json"
gate WAKE_ROLES=coordinator; ok 1 "$(grep -c 'reviews/r9/RESULT.json' "$W/list_coordinator.txt")" "coordinator woken for an unanswered review result"

# ---------------------------------------------------------------- devslot
DS="$TOOLS/devslot/devslot.sh"
P=$(( 20000 + ($$ % 20000) )); export DEVSLOT_DIR="$T/devslot" DEVSLOT_READY_WAIT=20 DEVSLOT_WAIT=30 ONE_REPO="$T"
SRV='python3 -m http.server $PORT --bind 127.0.0.1 --directory '"$T"
# M3: busy port is refused (old: a stray server answered, the tests ran, rc=0)
python3 -m http.server "$P" --bind 127.0.0.1 --directory "$T" >/dev/null 2>&1 & stray=$!
for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/$P) 2>/dev/null && break; sleep 0.1; done
DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD=false "$DS" m -- true 2>/dev/null; ok 76 $? "M3 port busy before start: refused (76)"
kill $stray; wait $stray 2>/dev/null
# M3: a server that answers and then dies does not pass
DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="timeout 3 python3 -m http.server $P --bind 127.0.0.1" "$DS" m -- sleep 4 2>/dev/null; ok 1 $? "M3 server that answers then dies: fails"
# M3: a server that dies while the command runs does not pass
DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'pkill -f "http.server $PORT"; sleep 1' 2>/dev/null; ok 1 $? "M3 server died during the command: fails"
# m9: a literal $PORT in DEVSLOT_SERVER_CMD reaches the server; exit code is the command's
DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'exit 3' 2>/dev/null; ok 3 $? "m9 \$PORT expands in the server command; rc = command's"
DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- true; ok 0 $? "devslot normal run: rc 0"
# M3: two slots run the same module on different ports
DEVSLOT_SLOTS=2 DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'echo $PORT > "$0"; sleep 4' "$T/port_a" & a=$!
sleep 1.5
DEVSLOT_SLOTS=2 DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'echo $PORT > "$0"' "$T/port_b"; rb=$?
wait $a; ra=$?
ok "0 0 $P $((P + 100))" "$ra $rb $(cat "$T/port_a" 2>/dev/null) $(cat "$T/port_b" 2>/dev/null)" "M3 per-slot port offset (slot 1 = base + 100)"
ok 2 "$(ls "$DEVSLOT_DIR"/server_m_slot*.log 2>/dev/null | wc -l | tr -d ' ')" "m1 one server log per slot (no shared log)"
# M1: CRON_SECRET comes from the checkout's .env.local when unset, and an explicit value wins
printf 'X=1\nCRON_SECRET="from-file"\n' > "$T/.env.local"
( unset CRON_SECRET; DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'echo "$CRON_SECRET" > "$0"' "$T/cs1" )
ok from-file "$(cat "$T/cs1" 2>/dev/null)" "M1 devslot loads CRON_SECRET from .env.local (quotes stripped)"
CRON_SECRET=mine DEVSLOT_PORT=$P DEVSLOT_SERVER_CMD="$SRV" "$DS" m -- bash -c 'echo "$CRON_SECRET" > "$0"' "$T/cs2"
ok mine "$(cat "$T/cs2" 2>/dev/null)" "M1 an explicit CRON_SECRET wins over the file"
ok 0 "$(grep -rc 'from-file' "$DEVSLOT_DIR" 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')" "M1 the secret is not written to any devslot log"
rm -f "$T/.env.local"

# ---------------------------------------------------------------- watchdog
WD="$TOOLS/devslot/watchdog.sh"; mkdir -p "$T/banned" "$T/ok"; cp "$(command -v sleep)" "$T/fakedevsrv"
for d in banned ok ok; do ( cd "$T/$d" && exec "$T/fakedevsrv" 60 ) & done
sleep 0.5
WATCH_COMM='^fakedevsrv' WATCH_MAX=2 WATCH_MIN_AVAIL_MB=0 WATCH_BANNED_CWD="$T/banned" WATCH_LOG="$T/wd.log" "$WD" --once --dry-run
ok 1 "$(grep -c 'reason=banned_cwd' "$T/wd.log")" "watchdog dry-run: banned server reported"
ok 0 "$(grep -c 'reason=over_max_servers' "$T/wd.log")" "m9 watchdog dry-run: banned server not counted again for over-max"
WATCH_COMM='^fakedevsrv' WATCH_MAX=1 WATCH_MIN_AVAIL_MB=0 WATCH_LOG="$T/wd2.log" "$WD" --once --dry-run
ok 2 "$(grep -c 'reason=over_max_servers' "$T/wd2.log")" "watchdog dry-run: over-max still fires (3 servers, max 1)"
pkill -f "$T/fakedevsrv" 2>/dev/null

# ---------------------------------------------------------------- run-role (dry runs only: no CLI is started)
RR="$TOOLS/run-role/run-role.sh"; R="$T/rr"; mkdir -p "$R/swarm/roles/"{crm,coordinator}
echo shared > "$R/swarm/CLAUDE.md"; echo crm > "$R/swarm/roles/crm/CLAUDE.md"; echo co > "$R/swarm/roles/coordinator/CLAUDE.md"
rr() { env ONE_REPO="$R" RUN_ROLE_CLI= "$RR" "$@" > "$T/rr.out" 2>&1; echo $?; }
ok 2 "$(rr 'Bad/Name' t --dry-run)" "run-role: bad role name refused"
ok 2 "$(rr erp t --dry-run)" "run-role: role without a charter refused"
ok 2 "$(rr crm t --cli nosuchcli --dry-run)" "run-role: unknown CLI refused"
ok 2 "$(rr crm '  ' --dry-run)" "run-role: empty task refused"
ok 0 "$(rr crm t --dry-run)" "run-role: claude dry run"
ok 1 "$(grep -c 'ONE_SESSION=crm-' "$T/rr.out")" "M4 run-role sets a session id per run"
ok 1 "$(grep -c "^cd $R/swarm/roles/crm\$" "$T/rr.out")" "run-role: CLI starts in the role folder"
ok 1 "$(grep -c '"Bash(git push \*)"' "$T/rr.out")" "run-role: git push is in the claude deny list"
ok 0 "$(rr coordinator t --dry-run)" "run-role: coordinator dry run"
ok 0 "$(grep -c '"Bash(git commit \*)"' "$T/rr.out")" "run-role: coordinator may not commit (no git-write set)"
ok 3 "$(rr crm t --cli codex)" "run-role: codex refuses to start without installed rules"
ok 0 "$(rr --install-codex-rules)" "run-role: codex rules install"
ok 1 "$(grep -c '"git", "push"\], decision="forbidden"' "$R/swarm/roles/crm/.codex/rules/one-role.rules")" "run-role: codex rules forbid git push"
ok 0 "$(rr crm t --cli codex --dry-run)" "run-role: codex dry run with fresh rules"
echo '{"about":"","deny":["git push"],"sets":{},"roles":{"*":["ls"]}}' > "$T/perm.json"
ok 3 "$(RUN_ROLE_PERMISSIONS="$T/perm.json" rr crm t --cli codex)" "run-role: codex refuses stale rules after permissions change"
ok 0 "$(rr crm t --cli gemini --dry-run)" "run-role: gemini dry run"
ok 1 "$(grep -c '^stdin: ' "$T/rr.out")" "run-role: gemini gets the rules on stdin"
ok 0 "$(rr crm t --cli opencode --dry-run)" "run-role: opencode dry run"

echo; [ "$bad" = 0 ] && echo "tool tests: all ok" || echo "tool tests: $bad BAD"
exit $([ "$bad" = 0 ] && echo 0 || echo 1)
