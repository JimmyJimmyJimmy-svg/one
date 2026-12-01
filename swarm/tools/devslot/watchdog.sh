#!/usr/bin/env bash
# watchdog.sh: enforce dev-server limits on a shared machine (Linux, reads /proc). Every WATCH_INTERVAL seconds:
#   - stop any dev server whose working directory is under WATCH_BANNED_CWD (e.g. copies of the app in /tmp)
#   - stop any dev server above WATCH_MAX_RSS_MB resident memory (dev servers leak)
#   - if more than WATCH_MAX servers run, stop the youngest extras
#   - if available memory is below WATCH_MIN_AVAIL_MB, stop the largest server
# Dev servers are selected by process NAME (comm, regex WATCH_COMM), never by command-line text, so an editor or a
# shell that mentions the name is never hit. A server listening on WATCH_EXEMPT_PORT (your local production or
# staging server) is never stopped. Stop = SIGTERM; every stop is logged with its reason.
#
# Config (environment): WATCH_COMM (default ^next-server), WATCH_MAX_RSS_MB (3584), WATCH_MAX (2),
#   WATCH_MIN_AVAIL_MB (1536), WATCH_BANNED_CWD (unset = off), WATCH_EXEMPT_PORT (unset = none),
#   WATCH_INTERVAL (20), WATCH_LOG (default <tmp>/one-devslot/watchdog.log)
# Flags: --once (one pass, then exit), --dry-run (log what it would stop, stop nothing)
set -u
ONCE=0; DRY=0
for a in "$@"; do case "$a" in --once) ONCE=1;; --dry-run) DRY=1;; -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0;; esac; done
COMM="${WATCH_COMM:-^next-server}"; MAXRSS=$(( ${WATCH_MAX_RSS_MB:-3584} * 1024 )); MAXN="${WATCH_MAX:-2}"
MINAVAIL=$(( ${WATCH_MIN_AVAIL_MB:-1536} * 1024 )); BANNED="${WATCH_BANNED_CWD:-}"; EXEMPT="${WATCH_EXEMPT_PORT:-}"
LOG="${WATCH_LOG:-${TMPDIR:-/tmp}/one-devslot/watchdog.log}"; mkdir -p "$(dirname "$LOG")"
exempt_pid() { [ -n "$EXEMPT" ] && command -v ss >/dev/null && ss -ltnpH 2>/dev/null | grep -E "[:.]$EXEMPT\b" | sed -nE 's/.*pid=([0-9]+).*/\1/p' | head -1; }
srv() { local x; x=$(exempt_pid); ps -eo pid=,comm= | awk -v x="${x:-none}" -v re="$COMM" '$2 ~ re && $1 != x {print $1}'; }
STOPPED=" "   # pids stopped (or, in --dry-run, that would be stopped) in this pass: not counted again
stop() {
  local p=$1 why=$2
  case "$STOPPED" in *" $p "*) return 0;; esac
  ps -o comm= -p "$p" 2>/dev/null | grep -qE "$COMM" || return 0     # re-check the name right before stopping
  echo "$(date -u +%FT%TZ) $([ $DRY = 1 ] && echo would-stop || echo stop) $p cwd=$(readlink /proc/$p/cwd 2>/dev/null) rss_kb=$(ps -o rss= -p $p | tr -d ' ') reason=$why" >> "$LOG"
  STOPPED="$STOPPED$p "
  [ $DRY = 1 ] || kill -TERM "$p" 2>/dev/null
}
left() { for p in $(srv); do case "$STOPPED" in *" $p "*) ;; *) echo "$p";; esac; done; }   # servers not yet stopped
while true; do
  STOPPED=" "
  for p in $(srv); do
    cwd=$(readlink /proc/$p/cwd 2>/dev/null); rss=$(ps -o rss= -p "$p" 2>/dev/null | tr -d ' ')
    [ -z "$rss" ] && continue
    if [ -n "$BANNED" ] && [[ "$cwd" == "$BANNED"* ]]; then stop "$p" banned_cwd; continue; fi
    [ "$rss" -gt "$MAXRSS" ] && stop "$p" rss_over_limit
  done
  live=$(for p in $(left); do echo "$(ps -o etimes= -p "$p" | tr -d ' ') $p"; done | sort -n)
  n=$(echo "$live" | grep -c .)
  if [ "$n" -gt "$MAXN" ]; then for p in $(echo "$live" | head -n $((n - MAXN)) | awk '{print $2}'); do stop "$p" over_max_servers; done; fi
  avail=$(awk '/MemAvailable/{print $2}' /proc/meminfo)
  if [ "${avail:-0}" -lt "$MINAVAIL" ] && [ "$STOPPED" = " " ]; then   # stopping anything this pass already frees memory
    big=$(for p in $(left); do echo "$(ps -o rss= -p "$p") $p"; done | sort -rn | head -1 | awk '{print $2}')
    [ -n "$big" ] && stop "$big" low_memory
  fi
  [ "$ONCE" = 1 ] && exit 0
  sleep "${WATCH_INTERVAL:-20}"
done
