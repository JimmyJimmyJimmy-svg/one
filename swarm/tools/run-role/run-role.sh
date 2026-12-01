#!/usr/bin/env bash
# run-role.sh: start one role of the One team with an agent CLI, headless, in the role's folder.
#
#   run-role.sh <slug> "<task>" [--cli claude|codex|gemini|opencode] [--dry-run]
#   run-role.sh --install-codex-rules          (once per checkout, and after editing permissions.json, for Codex)
#
# What it does: sets ONE_REPO / ONE_TEAM / ONE_WORK (defaults below), changes to $ONE_TEAM/roles/<slug>/, gives the
# CLI the shared rules ($ONE_TEAM/CLAUDE.md) and the role's charter as instructions, applies the role's command
# allow-list (permissions.json) in that CLI's own permission format, and logs the run to
# $ONE_WORK/runs/<slug>/<UTC>.log. Exit code = the CLI's (2 = bad arguments, 3 = Codex rules missing or stale).
#
# As the wake gate's dispatch command (the gate sets ROLE, TASK and the ONE_* variables):
#   WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude'
#
# Environment (all optional):
#   ONE_REPO        the fork checkout              default: the git checkout this script is in, else the current dir
#   ONE_TEAM        static team files              default: $ONE_REPO/swarm
#   ONE_WORK        run-time state (git-ignored)   default: $ONE_REPO/.one-team
#   ONE_SITE_REPO   site/content repo; made writable for the run when set
#   RUN_ROLE_CLI    claude | codex | gemini | opencode   default: claude (--cli wins)
#   RUN_ROLE_MODEL  model name passed to the CLI (--model / -m)
#   RUN_ROLE_ARGS   extra CLI arguments, split on spaces, placed before the prompt
#   RUN_ROLE_BIN    path of the CLI binary         default: the CLI's name on PATH
#   ONE_SESSION     session id for this run        default: <role>-<UTC>-<random>; exported to the CLI and logged
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
usage() { sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

ROLE="" TASK="" CLI="${RUN_ROLE_CLI:-claude}" DRY=0 INSTALL=0 POS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --cli) [ $# -ge 2 ] || usage; CLI="$2"; shift 2 ;;
    --cli=*) CLI="${1#--cli=}"; shift ;;
    --dry-run) DRY=1; shift ;;
    --install-codex-rules) INSTALL=1; shift ;;
    -h|--help) usage ;;
    *) POS+=("$1"); shift ;;
  esac
done

ONE_REPO="${ONE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || pwd)}"
ONE_TEAM="${ONE_TEAM:-$ONE_REPO/swarm}"
ONE_WORK="${ONE_WORK:-$ONE_REPO/.one-team}"
[ -d "$ONE_TEAM/roles" ] || { echo "run-role: no roles/ in ONE_TEAM=$ONE_TEAM" >&2; exit 2; }
ONE_REPO="$(cd "$ONE_REPO" && pwd)"; ONE_TEAM="$(cd "$ONE_TEAM" && pwd)"
export ONE_REPO ONE_TEAM ONE_WORK
[ -n "${ONE_SITE_REPO:-}" ] && export ONE_SITE_REPO
render() { python3 -I "$HERE/render_permissions.py" "$1" "$2" "$ONE_TEAM"; }

# Codex reads command rules only from .rules files on disk (no per-run flag): from .codex/rules/ in each folder
# between the checkout root and its working directory, unless you marked the checkout untrusted in your Codex
# config. So the rules live in each role folder, generated from permissions.json.
codex_rules() { echo "$ONE_TEAM/roles/$1/.codex/rules/one-role.rules"; }
if [ "$INSTALL" = 1 ]; then
  for d in "$ONE_TEAM"/roles/*/; do
    r="$(basename "$d")"; f="$(codex_rules "$r")"
    mkdir -p "$(dirname "$f")"; render codex "$r" > "$f"; echo "wrote $f"
  done
  exit 0
fi

[ ${#POS[@]} -eq 2 ] || usage
ROLE="${POS[0]}" TASK="${POS[1]}"
[[ "$ROLE" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "run-role: bad role name '$ROLE'" >&2; exit 2; }
RDIR="$ONE_TEAM/roles/$ROLE"
[ -f "$RDIR/CLAUDE.md" ] || { echo "run-role: no charter at $RDIR/CLAUDE.md" >&2; exit 2; }
[ -n "${TASK// }" ] || { echo "run-role: empty task" >&2; exit 2; }
case "$CLI" in claude|codex|gemini|opencode) ;; *) echo "run-role: unknown CLI '$CLI'" >&2; exit 2 ;; esac
export ROLE

UTC="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
# A session id per run, for logs and for the content pipeline's independence check (writer vs checker).
ONE_SESSION="${ONE_SESSION:-$ROLE-$UTC-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"; export ONE_SESSION
ALLOWED="$(render list "$ROLE")"
PROMPT="You are the $ROLE role of the One team. Your instructions are the shared rules ($ONE_TEAM/CLAUDE.md) and \
your charter ($RDIR/CLAUDE.md); they are loaded for you, and if you cannot see them, read both files now. Before \
anything else, read your notes: $RDIR/NOTES.md. The checkout is $ONE_REPO; run-time state is in $ONE_WORK. \
Commands you may run without asking (anything else is refused, or on Codex runs in a sandbox without network): \
$ALLOWED. Your session id is $ONE_SESSION (in the environment as ONE_SESSION). Type tool paths in full as listed; a command \
that starts with VAR=value or export is refused. Never push: the maintainer pushes. Your task: $TASK"

LOGDIR="$ONE_WORK/runs/$ROLE"; LOG="$LOGDIR/$UTC.log"
BIN="${RUN_ROLE_BIN:-$CLI}"
read -ra EXTRA <<< "${RUN_ROLE_ARGS:-}"
MODEL=(); STDIN_FILES=(); ENVV=()
DIRS=("$ONE_REPO"); [ -n "${ONE_SITE_REPO:-}" ] && DIRS+=("$ONE_SITE_REPO")

case "$CLI" in
  claude)
    # Loads CLAUDE.md from the working directory and every folder above it: the charter and the shared rules.
    [ -n "${RUN_ROLE_MODEL:-}" ] && MODEL=(--model "$RUN_ROLE_MODEL")
    # The prompt comes right after -p because --add-dir takes several values.
    CMD=("$BIN" -p "$PROMPT" --permission-mode acceptEdits --settings "$(render claude "$ROLE")"
         "${MODEL[@]}" "${EXTRA[@]}" --add-dir "${DIRS[@]}") ;;
  codex)
    # Loads AGENTS.md, or CLAUDE.md where there is none, in each folder from the checkout root down to here.
    want="$(render codex "$ROLE")"; f="$(codex_rules "$ROLE")"
    if [ ! -f "$f" ] || [ "$(cat "$f")" != "${want%$'\n'}" ]; then
      msg="run-role: Codex rules missing or stale at $f; run: $0 --install-codex-rules"
      if [ "$DRY" = 1 ]; then echo "WARNING: $msg" >&2; else echo "$msg" >&2; exit 3; fi
    fi
    [ -n "${RUN_ROLE_MODEL:-}" ] && MODEL=(-m "$RUN_ROLE_MODEL")
    ADD=(); for d in "${DIRS[@]}"; do ADD+=(--add-dir "$d"); done
    CMD=("$BIN" exec -s workspace-write "${ADD[@]}" -c 'project_doc_fallback_filenames=["CLAUDE.md"]'
         -c project_doc_max_bytes=65536 "${MODEL[@]}" "${EXTRA[@]}" "$PROMPT") ;;
  gemini)
    # Loads only GEMINI.md files, which the team does not use: the two files go in on stdin, ahead of the prompt.
    STDIN_FILES=("$ONE_TEAM/CLAUDE.md" "$RDIR/CLAUDE.md")
    POLICY="$LOGDIR/$UTC.gemini-policy.toml"
    [ -n "${RUN_ROLE_MODEL:-}" ] && MODEL=(-m "$RUN_ROLE_MODEL")
    CMD=("$BIN" --skip-trust --approval-mode auto_edit --policy "$POLICY" --include-directories "$(IFS=,; echo "${DIRS[*]}")"
         "${MODEL[@]}" "${EXTRA[@]}" -p "$PROMPT") ;;
  opencode)
    # The two files are named in its config; its own CLAUDE.md fallback is turned off so they load once.
    CFG="$(BASE="${OPENCODE_CONFIG_CONTENT:-}" PERM="$(render opencode "$ROLE")" SITE="${ONE_SITE_REPO:-}" \
      python3 -I -c '
import json, os, sys
cfg = json.loads(os.environ["BASE"] or "{}")
perm = json.loads(os.environ["PERM"])["permission"]
if os.environ["SITE"]:
    perm["external_directory"] = {os.environ["SITE"].rstrip("/") + "/*": "allow"}
cfg["permission"] = perm
cfg["instructions"] = sys.argv[1:]
cfg.setdefault("autoupdate", False); cfg.setdefault("share", "disabled")
print(json.dumps(cfg))' "$ONE_TEAM/CLAUDE.md" "$RDIR/CLAUDE.md")"
    ENVV=(OPENCODE_CONFIG_CONTENT="$CFG" OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1 OPENCODE_DISABLE_AUTOUPDATE=1)
    [ -n "${RUN_ROLE_MODEL:-}" ] && MODEL=(-m "$RUN_ROLE_MODEL")
    CMD=(env "${ENVV[@]}" "$BIN" run --title "$ROLE" "${MODEL[@]}" "${EXTRA[@]}" "$PROMPT") ;;
esac

if [ "$DRY" = 1 ]; then
  echo "cd $RDIR"
  echo "env ROLE=$ROLE ONE_SESSION=$ONE_SESSION ONE_REPO=$ONE_REPO ONE_TEAM=$ONE_TEAM ONE_WORK=$ONE_WORK${ONE_SITE_REPO:+ ONE_SITE_REPO=$ONE_SITE_REPO}"
  [ ${#STDIN_FILES[@]} -gt 0 ] && echo "stdin: ${STDIN_FILES[*]}"
  [ "$CLI" = gemini ] && echo "policy: $POLICY (rendered from permissions.json)"
  echo "log: $LOG"
  echo "command (one argument per line):"; printf '  %s\n' "${CMD[@]}"
  exit 0
fi

mkdir -p "$LOGDIR"
[ "$CLI" = gemini ] && render gemini "$ROLE" > "$POLICY"
{ echo "# run-role $UTC role=$ROLE cli=$CLI bin=$BIN cwd=$RDIR"
  echo "# task: ${TASK%%$'\n'*}"
  echo "# session: $ONE_SESSION"
  echo "# allowed: $ALLOWED"; } > "$LOG"
cd "$RDIR"
set +e
if [ ${#STDIN_FILES[@]} -gt 0 ]; then cat "${STDIN_FILES[@]}" | "${CMD[@]}"; else "${CMD[@]}" < /dev/null; fi \
  2>&1 | if [ -t 1 ]; then tee -a "$LOG"; else cat >> "$LOG"; fi
rc=${PIPESTATUS[0]}
set -e
echo "# exit $rc $(date -u +%FT%TZ)" >> "$LOG"
echo "run-role: $ROLE via $CLI exited $rc; log: $LOG"
exit "$rc"
