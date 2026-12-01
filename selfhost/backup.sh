#!/usr/bin/env bash
# Back up the One database: a pg_dump (custom format) of every One schema into ONE_BACKUP_DIR.
#   selfhost/backup.sh            dump, keep the newest ONE_BACKUP_KEEP (default 7), then (ONE_BACKUP_VERIFY=1)
#                                 run the restore test, then (ONE_BACKUP_OFFBOX_CMD set) copy the dump off the machine
#   selfhost/backup.sh --no-verify   skip the restore test this time
# one-backup.timer runs it nightly. Dumps are mode 0600. Prints the dump path on success; exits non-zero on failure.
set -euo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
[ -r "$ENV_FILE" ] && load_env_file "$ENV_FILE"
pg_path
VERIFY="${ONE_BACKUP_VERIFY:-1}"; [ "${1:-}" = --no-verify ] && VERIFY=0
DIR="${ONE_BACKUP_DIR:?ONE_BACKUP_DIR is not set}"; KEEP="${ONE_BACKUP_KEEP:-7}"; DB="${ONE_DB_NAME:-one}"
umask 077; mkdir -p "$DIR"
mapfile -t schemas < <(one_schemas)
[ "${#schemas[@]}" -gt 0 ] || die "database $DB has no One schemas (nothing to back up; run the migrations first)"
args=(); for s in "${schemas[@]}"; do args+=(-n "$s"); done
f="$DIR/one_$(date -u +%Y%m%dT%H%M%SZ).dump"
( db_env; pg_dump -Fc -d "$DB" "${args[@]}" -f "$f.partial" ) || { rm -f "$f.partial"; die "pg_dump failed"; }
mv "$f.partial" "$f"
log "backup $f ($(stat -c %s "$f") bytes, schemas: ${schemas[*]})"
# Retention: newest $KEEP dumps.
ls -1t "$DIR"/one_*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm -f
if [ "$VERIFY" = 1 ]; then "$ONE_SELFHOST_DIR/restore-test.sh" "$f"; fi
if [ -n "${ONE_BACKUP_OFFBOX_CMD:-}" ]; then
  cmd="${ONE_BACKUP_OFFBOX_CMD//\{file\}/$(printf '%q' "$f")}"
  bash -c "$cmd" || die "off-machine copy failed (ONE_BACKUP_OFFBOX_CMD)"
  log "copied off this machine"
fi
echo "$f"
