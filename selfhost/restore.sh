#!/usr/bin/env bash
# Restore the One database from a backup made by selfhost/backup.sh. REPLACES all One data in the database.
#   selfhost/restore.sh <dump> --yes
# Steps: stop one.service (when installed), drop the One schemas, pg_restore the dump, start one.service, check health.
# Run selfhost/restore-test.sh <dump> first if you are unsure about the dump.
set -euo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
[ -r "$ENV_FILE" ] && load_env_file "$ENV_FILE"
pg_path
f="${1:-}"; [ -n "$f" ] && [ -f "$f" ] || die "usage: selfhost/restore.sh <dump> --yes"
[ "${2:-}" = --yes ] || die "this replaces every One table in database ${ONE_DB_NAME:-one} with the dump. Re-run with --yes."
DB="${ONE_DB_NAME:-one}"
( db_env; pg_restore -l "$f" >/dev/null ) || die "not a readable pg_dump archive: $f"
stopped=0
if have_unit && sc -q is-active one.service; then log "stopping one.service"; sc stop one-cron.timer one.service; stopped=1; fi
mapfile -t schemas < <(one_schemas)
if [ "${#schemas[@]}" -gt 0 ]; then
  list="$(printf '"%s", ' "${schemas[@]}")"; list="${list%, }"
  log "dropping schemas: ${schemas[*]}"
  db_psql -d "$DB" -c "drop schema if exists $list cascade"
fi
( db_env; pg_restore -d "$DB" --exit-on-error "$f" ) || die "pg_restore failed; the One schemas may be partly restored. Fix the cause and run this again."
log "restored $f into $DB"
if [ "$stopped" = 1 ]; then
  sc start one.service one-cron.timer
  if wait_healthy "http://${ONE_HOST:-127.0.0.1}:${ONE_PORT:-3177}" 120; then log "one.service is healthy"; else die "one.service did not become healthy"; fi
fi
