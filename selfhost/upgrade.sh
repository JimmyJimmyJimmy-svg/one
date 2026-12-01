#!/usr/bin/env bash
# Upgrade One to a new version, or roll back the last upgrade.
#
#   selfhost/upgrade.sh [--ref <tag|branch|commit>]   upgrade (default: fast-forward the current branch)
#   selfhost/upgrade.sh --rollback --yes              go back to the version before the last upgrade
#
# Upgrade steps:
#   1. backup.sh (a dump taken right before the upgrade; its path is recorded)
#   2. record the current commit, then `git fetch` and check out --ref (or `git pull --ff-only`)
#   3. install dependencies, build into apps/web/.next-build, apply new migrations (install.sh --app-steps)
#   4. stop one.service, swap the new build in (the old one is kept as .next-prev), start, check /api/health
# The old server keeps serving during steps 1-3. Migrations only add to the schema, so the old version keeps working
# against the migrated database until the swap.
#
# Rollback steps: check out the recorded commit, rebuild, stop one.service, restore the pre-upgrade dump (this
# discards data written since the upgrade), swap, start. Without --restore-db=no the database is restored.
#   --restore-db=no   keep the current database (only when the upgrade added no migrations you need to undo)
#
# Run it as the account that owns the checkout (user install) or as root (system install).
# A checkout that is not a git repository: replace the files yourself, then run `selfhost/upgrade.sh --no-fetch`.
set -euo pipefail
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
. "$(dirname "$SELF")/lib.sh"
REF=""; ROLLBACK=0; YES=0; RESTORE_DB=yes; FETCH=1
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="${2:?}"; shift ;;
    --rollback) ROLLBACK=1 ;;
    --yes) YES=1 ;;
    --restore-db=no) RESTORE_DB=no ;;
    --no-fetch) FETCH=0 ;;
    -h|--help) sed -n '2,20p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
load_env_file "$ENV_FILE"
pg_path
SCOPE="${ONE_SYSTEMD_SCOPE:-user}"
STATE="$(dirname "$ENV_FILE")/upgrade-state"   # KEY=VALUE: previous_ref, pre_upgrade_dump, upgraded_at
cd "$ONE_REPO"
is_git() { git -C "$ONE_REPO" rev-parse --git-dir >/dev/null 2>&1; }
owner="$(stat -c %U "$ONE_REPO")"
as_owner() {   # run a command as the checkout's owner (system installs run this script as root)
  if [ "$(id -u)" = 0 ] && [ "$owner" != root ]; then
    (cd / && runuser -u "$owner" -- env PATH="$PATH" HOME="$(getent passwd "$owner" | cut -d: -f6)" "$@")
  else "$@"; fi
}
app_steps() { as_owner bash "$ONE_SELFHOST_DIR/install.sh" --app-steps --env-file "$ENV_FILE" --repo "$ONE_REPO" "$@"; }
swap_and_start() {
  local web="$ONE_REPO/apps/web"
  [ -d "$web/.next-build" ] || die "no new build in $web/.next-build"
  if have_unit; then sc stop one.service; fi
  rm -rf "$web/.next-prev"; [ -d "$web/.next-live" ] && mv "$web/.next-live" "$web/.next-prev"
  mv "$web/.next-build" "$web/.next-live"
  if have_unit; then
    sc start one.service
    wait_healthy "http://${ONE_HOST:-127.0.0.1}:${ONE_PORT:-3177}" 120 || die "one.service did not become healthy (see the journal: journalctl $([ "$SCOPE" = user ] && echo --user) -u one)"
    log "one.service is healthy"
  else
    warn "one.service is not installed: restart your server yourself"
  fi
}

if [ "$ROLLBACK" = 0 ]; then
  log "1/4 backup before the upgrade"
  dump="$("$ONE_SELFHOST_DIR/backup.sh" | tail -1)"
  prev=""
  if is_git; then prev="$(git rev-parse HEAD)"; fi
  (umask 077; printf 'previous_ref=%s\npre_upgrade_dump=%s\nupgraded_at=%s\n' "$prev" "$dump" "$(date -u +%FT%TZ)" > "$STATE")
  [ "$SCOPE" = system ] && chown "$owner" "$STATE"
  log "2/4 new source"
  if [ "$FETCH" = 1 ]; then
    is_git || die "$ONE_REPO is not a git checkout: replace the files, then run with --no-fetch"
    [ -z "$(git status --porcelain --untracked-files=no)" ] || die "the checkout has local changes; commit or stash them first"
    as_owner git fetch --tags --quiet
    if [ -n "$REF" ]; then as_owner git checkout --quiet "$REF"; else as_owner git pull --ff-only --quiet; fi
  fi
  log "   $( is_git && git log -1 --format='%h %s' || echo 'files replaced by hand' )"
  log "3/4 dependencies, build, migrations"
  app_steps
  log "4/4 swap and restart"
  swap_and_start
  log "upgrade done. To undo: selfhost/upgrade.sh --rollback --yes (restores the dump $dump)"
  exit 0
fi

# Rollback
[ -f "$STATE" ] || die "no recorded upgrade ($STATE missing)"
prev="$(sed -n 's/^previous_ref=//p' "$STATE")"; dump="$(sed -n 's/^pre_upgrade_dump=//p' "$STATE")"
msg="rollback checks out ${prev:-the previous files}"
[ "$RESTORE_DB" = yes ] && msg="$msg and restores $dump (data written since the upgrade is lost)"
[ "$YES" = 1 ] || die "$msg. Re-run with --yes."
if [ -n "$prev" ]; then
  is_git || die "recorded commit $prev but $ONE_REPO is not a git checkout"
  as_owner git checkout --quiet "$prev"
else
  warn "no commit recorded: put the previous version's files back by hand before continuing"
fi
log "rebuilding the previous version"
app_steps --skip-migrate
if [ "$RESTORE_DB" = yes ]; then
  [ -f "$dump" ] || die "pre-upgrade dump not found: $dump"
  if have_unit; then sc stop one-cron.timer one.service; fi   # restore.sh then leaves them stopped
  "$ONE_SELFHOST_DIR/restore.sh" "$dump" --yes
  if have_unit; then sc start one-cron.timer; fi
fi
swap_and_start
log "rolled back to ${prev:-the previous files}"
