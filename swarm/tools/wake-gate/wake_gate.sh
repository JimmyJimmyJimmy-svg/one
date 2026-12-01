#!/usr/bin/env bash
# wake_gate.sh: wake a role when an unanswered handoff file addressed to it is waiting and the role is not running.
#
# Nothing else starts a role for a One handoff, so run this on a timer (cron, systemd, launchd) in standalone mode.
# It also wakes the coordinator for a review result ($ONE_WORK/reviews/<UTC>_<slug>/RESULT.json) it has not answered.
# It is a gate, not a prompt: "answer your handoffs" holds because a process checks it (SW-11). One run = one pass.
#
# Config (environment):
#   ONE_REPO          the fork checkout (default: current directory)
#   ONE_TEAM          static team files: CLAUDE.md, roles/ (default: $ONE_REPO/swarm)
#   ONE_WORK          run-time state (default: $ONE_REPO/.one-team). Handoffs: $ONE_WORK/walls/<from>-to-<to>/*.json
#   WAKE_DISPATCH     command that starts one role. Receives ROLE, TASK, WAKE_LIST, ONE_TEAM, ONE_REPO, ONE_WORK in its
#                     environment; runs with the role folder as working directory. Example: 'claude -p "$TASK"'.
#                     Unset = dry run (prints only).
#   WAKE_ROLES        space-separated roles to watch (default: every folder in $ONE_TEAM/roles)
#   WAKE_STATE        state folder (default: $ONE_WORK/wake-gate): ledger.jsonl, wake.log, heartbeat, pids, lists
#   WAKE_DAILY_CAP    max wakes per role per UTC day (default 24)
#   WAKE_SETTLE_MIN   a handoff must be at least this many minutes old, so its writer has finished (default 2)
#   WAKE_RETRY_MIN    wait before re-waking for a handoff still unanswered after a run; doubles each time (default 15)
#   WAKE_MAX_TRIES    wakes per handoff before it is reported to the maintainer instead (default 4)
#   WAKE_FAIL_STOP    stop waking everyone after this many consecutive failed dispatches (default 2)
#   WAKE_COORDINATOR  role woken for new review results (default: coordinator)
# Flags: --once-role <role> (check one role only), --dry-run (never dispatch),
#        --list-open (print every open handoff, one path per line relative to $ONE_WORK, and exit; no waking), -h
# A handoff is answered only when a later file from its addressee names it in payload.in_reply_to (string or list).
set -u
usage() { sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; }
DRY=0; ONLY=""; LIST=0
while [ $# -gt 0 ]; do case "$1" in
  --dry-run) DRY=1;; --list-open) LIST=1; DRY=1;; --once-role) ONLY="$2"; shift;; -h|--help) usage; exit 0;; *) echo "unknown flag $1" >&2; exit 2;; esac; shift; done
REPO="${ONE_REPO:-$PWD}"; TEAM="${ONE_TEAM:-$REPO/swarm}"; WORK="${ONE_WORK:-$REPO/.one-team}"
[ -d "$WORK/walls" ] || { echo "no handoff folder at $WORK/walls (set ONE_WORK or ONE_REPO)" >&2; exit 2; }
WORK="$(cd "$WORK" && pwd)"; [ -d "$TEAM" ] && TEAM="$(cd "$TEAM" && pwd)"
COORD="${WAKE_COORDINATOR:-coordinator}"
ST="${WAKE_STATE:-$WORK/wake-gate}"; mkdir -p "$ST/pids" "$ST/lists"
LEDGER="$ST/ledger.jsonl"; LOG="$ST/wake.log"; touch "$LEDGER"
CAP="${WAKE_DAILY_CAP:-24}"; SETTLE="${WAKE_SETTLE_MIN:-2}"; FAILSTOP="${WAKE_FAIL_STOP:-2}"
RETRY="${WAKE_RETRY_MIN:-15}"; TRIES="${WAKE_MAX_TRIES:-4}"
[ -z "${WAKE_DISPATCH:-}" ] && DRY=1
if [ "$LIST" = 0 ]; then exec 9>"$ST/lock"; flock -n 9 || exit 0; fi   # one gate at a time (listing needs no lock)
now=$(date -u +%FT%TZ)
jlist() { python3 -c 'import json,sys; print(json.dumps([l for l in sys.stdin.read().splitlines() if l]))'; }

# Liveness (SW-10): if the last dispatches failed, stop waking and tell the maintainer once per 12 h.
[ "$LIST" = 1 ] && FAILSTOP=999999
fails=$(grep '"event":"exit"' "$LEDGER" 2>/dev/null | tail -n "$FAILSTOP" | grep -vc '"rc":0')
nexits=$(grep -c '"event":"exit"' "$LEDGER" 2>/dev/null)
if [ "${nexits:-0}" -ge "$FAILSTOP" ] && [ "${fails:-0}" -ge "$FAILSTOP" ]; then
  W="$WORK/walls/wake-gate-to-maintainer"; mkdir -p "$W"
  if [ -z "$(find "$W" -name '*_DISPATCH_FAILING.json' -mmin -720 2>/dev/null)" ]; then
    cat > "$W/${now//:/-}_DISPATCH_FAILING.json" <<EOF
{"id":"wake-gate-to-maintainer::$now::dispatch_failing","from":"wake-gate","to":"maintainer","type":"surprise","status":"PENDING","created_at":"$now",
 "payload":{"what":"The last $FAILSTOP role dispatches exited non-zero (see $ST/wake.log). Waking is paused until a dispatch succeeds. Common cause: the agent CLI's login expired."},
 "citations":["SW-10","F-CT-12"],
 "anti_binder":{"statement":"keep dispatching","why_rejected":"every dispatch fails and burns the daily cap","resurrection_condition":"run one dispatch by hand; when it exits 0 the gate resumes"}}
EOF
  fi
  echo "$now dispatch failing; not waking" >> "$LOG"; echo "$now PAUSED" > "$ST/heartbeat"; exit 0
fi

roles="${WAKE_ROLES:-$(ls "$TEAM/roles" 2>/dev/null)}"
[ -n "$ONLY" ] && roles="$ONLY"
for role in $roles; do
  pidf="$ST/pids/$role.pid"
  if [ "$LIST" = 0 ] && [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then continue; fi   # running
  # Prints "W <path>" for each handoff to wake the role for now, "S <path>" for each one that used up its tries.
  out=$(python3 - "$WORK" "$role" "$([ "$LIST" = 1 ] && echo 0 || echo "$SETTLE")" "$([ "$role" = "$COORD" ] && echo 1 || echo 0)" "$LEDGER" "$RETRY" "$TRIES" "$LIST" <<'PY'
import glob, json, os, sys, time, datetime as dt
work, role, settle, coord, ledger, retry, tries = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4] == "1", sys.argv[5], float(sys.argv[6]), int(sys.argv[7])
listing = sys.argv[8] == "1"
walls, now = f"{work}/walls", time.time()
ts = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
# Per-handoff history from the ledger: how often the role was woken for it, when last, and when its runs ended.
wakes, last_wake, last_exit, reported = {}, {}, 0.0, set()
for line in open(ledger, errors="ignore"):
    try: e = json.loads(line)
    except Exception: continue
    if e.get("role") != role: continue
    try: t = ts(e["utc"])
    except Exception: t = 0.0
    if e.get("event") == "wake":
        for f in e.get("files", []): wakes[f] = wakes.get(f, 0) + 1; last_wake[f] = t
    elif e.get("event") == "exit": last_exit = max(last_exit, t)
    elif e.get("event") == "stuck": reported.update(e.get("files", []))
# What the role wrote: its handoffs, plus review results it authored (the reviewer answers with RESULT.json).
outgoing = [(os.path.getmtime(o), o) for o in glob.glob(f"{walls}/{role}-to-*/*.json")]
for o in glob.glob(f"{work}/reviews/*/RESULT.json"):
    try:
        if json.load(open(o)).get("from") == role: outgoing.append((os.path.getmtime(o), o))
    except Exception: pass
def replies(o):   # the names a file answers: payload.in_reply_to, a string or a list
    try: r = (json.load(open(o)).get("payload") or {}).get("in_reply_to")
    except Exception: return []
    return [r] if isinstance(r, str) else [x for x in r if isinstance(x, str)] if isinstance(r, list) else []
def names_in(r):   # an in_reply_to entry may be a file name, a path, or an id; compare whole names only
    parts = [p for p in r.replace("\\", "/").split("/") if p]
    base = parts[-1] if parts else r
    return {r, base, base[:-5] if base.endswith(".json") else base, *parts}
def answered(m, *names):
    want = {n for n in names if n}
    for om, o in outgoing:
        if om < m: continue
        if any(want & names_in(r) for r in replies(o)): return True
    return False
cands = []
for f in sorted(glob.glob(f"{walls}/*-to-{role}/*.json")):
    m = os.path.getmtime(f)
    if now - m < settle * 60: continue
    try: w = json.load(open(f))
    except Exception: continue
    if not isinstance(w, dict): continue
    if "source" in w or "target" in w: continue          # another tool's task file, not a One handoff
    # Requests and results both wait for the addressee; acks and info never wake anyone. The status field is the
    # sender's and is not read: a handoff is answered only when a later file from the addressee names it.
    if str(w.get("type", "")).lower() in ("ack", "info"): continue
    stem = os.path.basename(f).rsplit(".", 1)[0]
    if answered(m, stem, str(w.get("id", ""))): continue
    cands.append(f)
if coord:   # a review result the coordinator has not yet named in a handoff of its own
    for f in sorted(glob.glob(f"{work}/reviews/*/RESULT.json")):
        m = os.path.getmtime(f)
        if now - m < settle * 60: continue
        if answered(m, os.path.basename(os.path.dirname(f))): continue
        cands.append(f)
for f in cands:
    rel = os.path.relpath(f, work); k = wakes.get(rel, 0)
    if listing: print("O", rel); continue
    if k == 0: print("W", rel); continue
    if k >= tries:
        if rel not in reported: print("S", rel)
        continue
    since = max(last_wake[rel], last_exit)   # from the end of the last run, if it ended after that wake
    if now - since >= retry * 60 * 2 ** (k - 1): print("W", rel)
PY
)
  if [ "$LIST" = 1 ]; then echo "$out" | sed -n 's/^O //p'; continue; fi
  wl=$(echo "$out" | sed -n 's/^W //p'); sl=$(echo "$out" | sed -n 's/^S //p')
  if [ -n "$sl" ] && [ "$DRY" = 0 ]; then
    W="$WORK/walls/wake-gate-to-maintainer"; mkdir -p "$W"
    python3 - "$W/${now//:/-}_${role}_UNANSWERED.json" "$role" "$now" "$TRIES" "$sl" <<'PY'
import json, sys
p, role, now, tries, files = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5].splitlines()
json.dump({"id": f"wake-gate-to-maintainer::{now}::{role}_unanswered", "from": "wake-gate", "to": "maintainer", "type": "surprise",
  "status": "PENDING", "created_at": now,
  "payload": {"what": f"Role {role} was woken {tries} times for these files and has not answered them. The gate no longer wakes it for them.",
              "files": files, "next": "Open the role by hand, or close the files: an ack from that role naming them in in_reply_to, or move them to _archive/."},
  "citations": ["SW-4", "SW-10"],
  "anti_binder": {"statement": "keep re-waking until answered", "why_rejected": "a role that cannot answer burns its daily cap on every pass",
                  "resurrection_condition": "raise WAKE_MAX_TRIES, or re-send the request as a new file"}}, open(p, "w"), indent=1)
PY
    echo "{\"utc\":\"$now\",\"role\":\"$role\",\"event\":\"stuck\",\"files\":$(echo "$sl" | jlist)}" >> "$LEDGER"
    echo "$now $role unanswered after $TRIES wakes: $(echo "$sl" | tr '\n' ' ')" >> "$LOG"
  fi
  [ -z "$wl" ] && continue
  count=$(echo "$wl" | grep -c .)
  n=$(grep -c "\"utc\":\"$(date -u +%F)[^\"]*\",\"role\":\"$role\",\"event\":\"wake\"" "$LEDGER" 2>/dev/null)
  if [ "${n:-0}" -ge "$CAP" ]; then echo "$now $role daily cap $CAP reached ($count waiting)" >> "$LOG"; continue; fi
  if [ "$DRY" = 1 ]; then echo "would wake $role for $count file(s): $(echo "$wl" | tr '\n' ' ')"; continue; fi
  lf="$ST/lists/${role}_${now//:/-}.txt"; echo "$wl" > "$lf"
  task="Wake gate: $count handoff file(s) or review result(s) for you are waiting. Their paths (relative to $WORK) are listed one per line in $lf. Read every one and your NOTES.md, act on them per your CLAUDE.md, then reply as your charter says. Do not end your turn while background helpers run."
  rdir="$TEAM/roles/$role"; [ -d "$rdir" ] || rdir="$TEAM"
  echo "{\"utc\":\"$now\",\"role\":\"$role\",\"event\":\"wake\",\"files\":$(echo "$wl" | jlist),\"list\":\"$lf\"}" >> "$LEDGER"
  ( cd "$rdir" && export ROLE="$role" TASK="$task" WAKE_LIST="$lf" ONE_TEAM="$TEAM"
    export ONE_REPO="$REPO" ONE_WORK="$WORK"
    setsid bash -c "$WAKE_DISPATCH" >> "$ST/$role.out" 2>&1 9>&-; rc=$?
    echo "{\"utc\":\"$(date -u +%FT%TZ)\",\"role\":\"$role\",\"event\":\"exit\",\"rc\":$rc}" >> "$LEDGER"; rm -f "$pidf" ) 9>&- &
  echo $! > "$pidf"
  echo "$now woke $role for $count file(s), list $lf" >> "$LOG"
done
[ "$LIST" = 1 ] && exit 0
echo "$now ok" > "$ST/heartbeat"
