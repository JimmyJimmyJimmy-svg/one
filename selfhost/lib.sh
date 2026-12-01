# shellcheck shell=bash
# Shared helpers for the self-host scripts. Sourced, never run directly.
#
# Settings come from the environment, then from the env file ($ONE_ENV_FILE). Nothing here prints a secret.

ONE_SELFHOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${ONE_REPO:=$(cd "$ONE_SELFHOST_DIR/.." && pwd)}"

log()  { printf '[one] %s\n' "$*" >&2; }
warn() { printf '[one] WARNING: %s\n' "$*" >&2; }
die()  { printf '[one] ERROR: %s\n' "$*" >&2; exit 1; }

# Scope: "system" when run as root, else "user". ONE_SYSTEMD_SCOPE overrides.
default_scope() { if [ "$(id -u)" = 0 ]; then echo system; else echo user; fi; }

# Default env file location for a scope.
default_env_file() {
  if [ "${1:-user}" = system ]; then echo /etc/one/one.env
  else echo "${XDG_CONFIG_HOME:-$HOME/.config}/one/one.env"; fi
}

# Load KEY=VALUE lines from an env file into the environment. Values already set in the environment win.
# No shell evaluation: the file is data, not a script. Surrounding single or double quotes are removed.
load_env_file() {
  local f="$1" line key val
  [ -f "$f" ] || die "env file not found: $f (run selfhost/install.sh first, or set ONE_ENV_FILE)"
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[2]}"; val="${BASH_REMATCH[3]}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
    [ -n "${!key+x}" ] && continue
    export "$key=$val"
  done < "$f"
}

# Use Postgres client binaries from ONE_PG_BIN when set (e.g. a version-specific bin directory).
pg_path() { if [ -n "${ONE_PG_BIN:-}" ]; then PATH="$ONE_PG_BIN:$PATH"; export PATH; fi; }

# psql / pg_dump / pg_restore against the One database as the app role. The password travels in PGPASSWORD
# (environment), never on the command line.
db_env() {
  export PGHOST="${ONE_DB_HOST:-127.0.0.1}" PGPORT="${ONE_DB_PORT:-5432}" PGUSER="${ONE_DB_USER:-one}"
  export PGPASSWORD="${ONE_DB_PASSWORD:-}" PGOPTIONS="-c client_min_messages=warning"
  if [ "${ONE_DB_SSL:-}" = disable ]; then export PGSSLMODE=disable; else export PGSSLMODE=require; fi
}
db_psql() { ( db_env; psql -X -v ON_ERROR_STOP=1 -qAt "$@" ); }

# systemctl for the scope the units were installed in.
sc() {
  if [ "${ONE_SYSTEMD_SCOPE:-$(default_scope)}" = system ]; then systemctl "$@"
  else XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user "$@"; fi
}
have_unit() { command -v systemctl >/dev/null 2>&1 && sc cat one.service >/dev/null 2>&1; }

# The One database's schemas (core "one" and one per module, "one_<module>").
one_schemas() {
  db_psql -d "${ONE_DB_NAME:-one}" -c "select nspname from pg_namespace where nspname = 'one' or nspname like 'one\_%' order by 1"
}

# Wait until GET <url>/api/health answers 200 (default 120 s).
wait_healthy() {
  local url="$1" secs="${2:-120}" i
  for ((i = 0; i < secs; i++)); do
    if curl -fsS -m 5 -o /dev/null "$url/api/health" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
