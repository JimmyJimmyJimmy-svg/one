#!/usr/bin/env bash
# devslot.sh: run a test command against a dev server, with a cap on how many dev servers run at once.
#
# Usage: devslot.sh <module> -- <command...>
#   Waits for a free slot (flock), starts the module's dev server in the repo, waits until it answers, runs your
#   command (PORT, DEVSLOT_URL, DEVSLOT_SLOT are exported to it), then stops the server and frees the slot.
#   Exit code = your command's. 75 = no slot within DEVSLOT_WAIT. 76 = the slot's port was already in use before the
#   server started (a stray server would answer instead of yours). 1 = the server did not answer, the port was answered
#   by a process that is not this server, or the server died before or while your command ran.
#
# Config (environment):
#   ONE_REPO            repo to run the server in (default: current directory)
#   DEVSLOT_SERVER_CMD  server command (default: "pnpm dev:module <module> --only"). PORT is exported, so a literal
#                       $PORT in it works, e.g. 'npx next dev -p $PORT' (single quotes, so your shell keeps it literal)
#   DEVSLOT_PORT        base port (default: the module's port read from $ONE_REPO/scripts/dev-module.mjs, else 3000)
#   DEVSLOT_SLOTS       how many servers may run at once on this machine (default 1)
#   DEVSLOT_PORT_STEP   slot i uses base port + i * step, so two slots never share a port. Default 100 when
#                       DEVSLOT_SERVER_CMD is set (it should listen on $PORT); 0 for the default command, whose module
#                       ports are fixed. Runs that end up on the same port queue for it (port lock), never collide.
#   DEVSLOT_DIR         lock + log folder shared by everyone using the same slots (default: <tmp>/one-devslot)
#   DEVSLOT_WAIT        seconds to wait for a slot (default 5400)
#   DEVSLOT_READY_WAIT  seconds to wait for the server to answer (default 360)
#   DEVSLOT_ENV_FILE    file CRON_SECRET is loaded from when it is not set (default: $ONE_REPO/.env.local)
set -u
[ $# -ge 1 ] && [ "$1" != "-h" ] && [ "$1" != "--help" ] || { sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
m=$1; shift; [ "${1:-}" = "--" ] && shift
[ $# -ge 1 ] || { echo "devslot: no command given" >&2; exit 2; }
ROOT="${ONE_REPO:-$PWD}"; ROOT="$(cd "$ROOT" && pwd)"
DIR="${DEVSLOT_DIR:-${TMPDIR:-/tmp}/one-devslot}"; mkdir -p "$DIR"; LOG="$DIR/slot.log"
N="${DEVSLOT_SLOTS:-1}"; WAIT="${DEVSLOT_WAIT:-5400}"
if [ -z "${DEVSLOT_PORT:-}" ] && [ -f "$ROOT/scripts/dev-module.mjs" ]; then
  DEVSLOT_PORT=$(grep -oE "\b$m: *[0-9]{4,5}" "$ROOT/scripts/dev-module.mjs" | head -1 | grep -oE '[0-9]+$')
fi
BASE="${DEVSLOT_PORT:-3000}"
if [ -n "${DEVSLOT_SERVER_CMD:-}" ]; then SERVER_CMD="$DEVSLOT_SERVER_CMD"; STEP="${DEVSLOT_PORT_STEP:-100}"
else SERVER_CMD="pnpm dev:module $m --only"; STEP="${DEVSLOT_PORT_STEP:-0}"; fi
ts() { date -u +%FT%TZ; }

listening() { timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1" 2>/dev/null; }
# PID of the process listening on port $1, if this user may see it (needs ss); empty if unknown.
listener_pid() { command -v ss >/dev/null && ss -ltnpH "sport = :$1" 2>/dev/null | sed -nE 's/.*pid=([0-9]+).*/\1/p' | head -1; }
echo "$(ts) $m queued (base port $BASE)" >> "$LOG"
got=""; t0=$(date +%s)
while [ -z "$got" ]; do
  for i in $(seq 0 $((N - 1))); do
    exec 9>"$DIR/slot$i.lock"
    if flock -n 9; then got=$i; break; fi
    exec 9>&-
  done
  [ -n "$got" ] && break
  [ $(( $(date +%s) - t0 )) -ge "$WAIT" ] && { echo "$(ts) $m slot wait timed out" >> "$LOG"; echo "devslot: no slot free after ${WAIT}s" >&2; exit 75; }
  sleep 5
done
PORT=$(( BASE + got * STEP ))
exec 8>"$DIR/port$PORT.lock"            # same port in two slots (fixed-port command): queue, do not collide
left=$(( WAIT - ($(date +%s) - t0) )); [ "$left" -lt 1 ] && left=1
flock -w "$left" 8 || { echo "$(ts) $m port $PORT lock wait timed out" >> "$LOG"; echo "devslot: port $PORT not free after ${WAIT}s" >&2; exit 75; }
echo "$(ts) $m acquired slot$got (port $PORT)" >> "$LOG"
if listening "$PORT"; then
  echo "$(ts) $m port $PORT busy before start; refused" >> "$LOG"
  echo "devslot: port $PORT is already in use (pid $(listener_pid "$PORT")); stop that server or set DEVSLOT_PORT" >&2; exit 76
fi

cd "$ROOT"
export PORT DEVSLOT_SLOT=$got
# Test tools need CRON_SECRET; load it from the checkout's env file when the caller has not (value never printed),
# so a headless role need not export it (an export is not on the roles' command allow-list).
EF="${DEVSLOT_ENV_FILE:-$ROOT/.env.local}"
if [ -z "${CRON_SECRET:-}" ] && [ -f "$EF" ]; then
  v="$(grep -m1 '^CRON_SECRET=' "$EF" | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")"; [ -n "$v" ] && export CRON_SECRET="$v"; unset v
fi
SLOG="$DIR/server_${m}_slot$got.log"
setsid bash -c "exec $SERVER_CMD" > "$SLOG" 2>&1 8>&- 9>&- & spid=$!
stop() { kill -TERM -- -"$spid" 2>/dev/null; sleep 2; kill -KILL -- -"$spid" 2>/dev/null; }
alive() { kill -0 "$spid" 2>/dev/null; }
# The listener must belong to our server's session (setsid makes $spid the session leader). Unknown owner = trust
# the liveness check alone (ss missing, or it cannot see the pid).
ours() { local p s; p=$(listener_pid "$PORT"); [ -z "$p" ] && return 0; s=$(ps -o sid= -p "$p" 2>/dev/null | tr -d ' '); [ "$s" = "$spid" ]; }
trap 'stop; exit 130' INT TERM
up=0; end=$(( $(date +%s) + ${DEVSLOT_READY_WAIT:-360} ))
while [ "$(date +%s)" -lt "$end" ]; do
  alive || break
  if listening "$PORT"; then up=1; break; fi
  sleep 2
done
sleep 1   # a server that answers once and then crashes must not pass
if [ "$up" != 1 ] || ! alive; then echo "devslot: server did not answer on port $PORT or exited (log: $SLOG; if your server command ignores \$PORT, set DEVSLOT_PORT_STEP=0)" >&2; stop; exit 1; fi
if ! ours; then echo "devslot: port $PORT is answered by pid $(listener_pid "$PORT"), not by this server (log: $SLOG)" >&2; stop; exit 1; fi
DEVSLOT_URL="http://127.0.0.1:$PORT" "$@" 8>&- 9>&-; rc=$?
if ! alive; then
  echo "devslot: the server exited while your command ran; result not trusted (log: $SLOG)" >&2
  [ "$rc" = 0 ] && rc=1
fi
stop
echo "$(ts) $m released slot$got rc=$rc" >> "$LOG"
exit $rc
