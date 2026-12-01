#!/usr/bin/env bash
# Prove a backup can be restored: restore a dump into a scratch database, compare it with the live database, drop it.
#   selfhost/restore-test.sh [dump]      default: the newest dump in ONE_BACKUP_DIR
# Fails when the restore errors, when the scratch copy has no One tables, or when the set of tables differs from the
# live database. Row counts that differ are reported (the live database may have changed since the dump).
# Needs the app role's CREATEDB privilege (install.sh grants it). The live database is only read.
set -euo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
[ -r "$ENV_FILE" ] && load_env_file "$ENV_FILE"
pg_path
DB="${ONE_DB_NAME:-one}"
f="${1:-$(ls -1t "${ONE_BACKUP_DIR:?}"/one_*.dump 2>/dev/null | head -1)}"
[ -n "$f" ] && [ -f "$f" ] || die "no dump to test (pass a path or run selfhost/backup.sh)"
SCRATCH="${DB}_restore_test"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"; db_psql -d "$DB" -c "drop database if exists \"$SCRATCH\"" >/dev/null 2>&1 || true' EXIT
counts() {  # one line per One table: schema.table rows
  db_psql -d "$1" <<'SQL'
select format('select %L || '' '' || count(*) from %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname)
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p') and (n.nspname = 'one' or n.nspname like 'one\_%') order by 1
\gexec
SQL
}
db_psql -d "$DB" -c "drop database if exists \"$SCRATCH\"" -c "create database \"$SCRATCH\""
( db_env; pg_restore -d "$SCRATCH" --exit-on-error "$f" ) || die "restore of $f FAILED"
counts "$SCRATCH" | sort > "$TMP/restored"; counts "$DB" | sort > "$TMP/live"
n="$(wc -l < "$TMP/restored")"
[ "$n" -gt 0 ] || die "restore test FAILED: the restored copy has no One tables"
if ! diff <(cut -d' ' -f1 "$TMP/live") <(cut -d' ' -f1 "$TMP/restored") > "$TMP/tables.diff"; then
  cat "$TMP/tables.diff" >&2; die "restore test FAILED: the restored copy has a different set of tables than the live database"
fi
rows=0; while read -r _ c; do rows=$((rows + c)); done < "$TMP/restored"
if diff -q "$TMP/live" "$TMP/restored" >/dev/null; then
  log "restore test OK: $f -> $n tables, $rows rows, identical to the live database"
else
  log "restore test OK: $f -> $n tables, $rows rows; row counts differ from live in $(diff "$TMP/live" "$TMP/restored" | grep -c '^>') tables (changes since the dump)"
fi
