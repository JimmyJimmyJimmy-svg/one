#!/usr/bin/env bash
# Install One on a Linux server with one command.
#
#   selfhost/install.sh [options]
#
# What it does, in order (each step is safe to run again):
#   1. checks the tools: Node.js >= 22.9, pnpm (or corepack / npx), Postgres client tools, curl; Postgres server >= 16
#   2. writes the env file from selfhost/one.env.example with fresh secrets (kept as is if it already exists)
#   3. creates the database roles and the database (selfhost/sql/roles.sql + an app login role + a database it owns)
#   4. installs dependencies, builds the app, applies the database migrations
#   5. optional: loads a demo workspace (--demo)
#   6. installs and starts systemd units: the web server, the 5-minute scheduler tick, the nightly backup
#   7. waits for GET /api/health
#
# Options:
#   --user              install systemd user units (default when not run as root)
#   --system            install system units (default when run as root); the app runs as --service-user
#   --service-user U    system install: the account that runs One (default: the owner of the checkout; never root)
#   --env-file PATH     env file (default ~/.config/one/one.env, or /etc/one/one.env with --system)
#   --repo PATH         the One checkout (default: the directory above selfhost/)
#   --demo              load the demo workspace (accounts demo-owner@example.com / demo-member@example.com)
#   --skip-db           do not create roles or the database (you created them; see docs/developer/SELF_HOSTING.md)
#   --skip-deps         do not run pnpm install
#   --skip-build        do not build the app
#   --skip-migrate      do not apply migrations
#   --no-units          do not install systemd units (run the server yourself: selfhost/run-server.sh)
#   --render-units DIR  write the rendered units to DIR and do not install or start them
#   --no-start          install the units but do not start them
#   -h, --help          show this help
#
# Settings read from the environment when the env file is first written (all optional):
#   ONE_APP_URL ONE_HOST ONE_PORT ONE_DB_HOST ONE_DB_PORT ONE_DB_NAME ONE_DB_USER ONE_DB_PASSWORD ONE_BACKUP_DIR
#   ONE_DB_SSL ONE_PG_BIN ONE_DEMO_PASSWORD
# Database administration (roles, database) uses, in this order: ONE_PG_ADMIN_URL if set; when run as root, the local
# "postgres" account over the Unix socket; otherwise psql's own settings (PGHOST, PGPORT, PGUSER, ~/.pgpass).
set -euo pipefail
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
# shellcheck source=selfhost/lib.sh
. "$(dirname "$SELF")/lib.sh"

SCOPE=""; ENV_FILE="${ONE_ENV_FILE:-}"; SVC_USER=""; DEMO=0; SKIP_DB=0; SKIP_DEPS=0; SKIP_BUILD=0; SKIP_MIGRATE=0
NO_UNITS=0; RENDER_DIR=""; NO_START=0; APP_STEPS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user) SCOPE=user ;;
    --system) SCOPE=system ;;
    --service-user) SVC_USER="${2:?}"; shift ;;
    --env-file) ENV_FILE="${2:?}"; shift ;;
    --repo) ONE_REPO="$(cd "${2:?}" && pwd)"; shift ;;
    --demo) DEMO=1 ;;
    --skip-db) SKIP_DB=1 ;;
    --skip-deps) SKIP_DEPS=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --skip-migrate) SKIP_MIGRATE=1 ;;
    --no-units) NO_UNITS=1 ;;
    --render-units) RENDER_DIR="${2:?}"; shift ;;
    --no-start) NO_START=1 ;;
    --app-steps) APP_STEPS=1 ;;   # internal: deps + build + migrate (+ demo), run as the service user
    -h|--help) sed -n '2,35p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done
SCOPE="${SCOPE:-$(default_scope)}"
ENV_FILE="${ENV_FILE:-$(default_env_file "$SCOPE")}"
export ONE_REPO ONE_ENV_FILE="$ENV_FILE"
pg_path

# ---------------------------------------------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------------------------------------------
PNPM=()
find_pnpm() {
  local want; want="$(node -e 'const p=require(process.argv[1]).packageManager||"";process.stdout.write(p.startsWith("pnpm@")?p.slice(5):"")' "$ONE_REPO/package.json")"
  if command -v pnpm >/dev/null 2>&1; then PNPM=(pnpm)
  elif command -v corepack >/dev/null 2>&1; then PNPM=(corepack pnpm)
  else PNPM=(npx -y "pnpm@${want:-latest}"); fi
}

rand_hex() { node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'; }
urlenc() { V="$1" node -e 'process.stdout.write(encodeURIComponent(process.env.V))'; }

# Set KEY=VALUE in a file (replaces an existing KEY= line, else appends). Value is passed through the environment.
set_kv() {
  local f="$1" k="$2" v="$3"
  case "$v" in *[[:space:]]*) v="\"$v\"" ;; esac
  K="$k" V="$v" awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] }
    index($0, k "=") == 1 { print k "=" v; done = 1; next } { print } END { if (!done) print k "=" v }' "$f" > "$f.tmp"
  cat "$f.tmp" > "$f"; rm -f "$f.tmp"
}

admin_psql() {
  export PGOPTIONS="-c client_min_messages=warning"
  if [ -n "${ONE_PG_ADMIN_URL:-}" ]; then psql -X -v ON_ERROR_STOP=1 -qAt -d "$ONE_PG_ADMIN_URL" "$@"
  elif [ "$(id -u)" = 0 ] && [ -z "${PGHOST:-}${PGUSER:-}" ] && id postgres >/dev/null 2>&1; then
    (cd / && runuser -u postgres -- env PGOPTIONS="$PGOPTIONS" psql -X -v ON_ERROR_STOP=1 -qAt -d postgres "$@")
  else psql -X -v ON_ERROR_STOP=1 -qAt -d "${PGDATABASE:-postgres}" "$@"; fi
}

valid_ident() { [[ "$1" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; }

# ---------------------------------------------------------------------------------------------------------------
# App steps (run as the account that owns the checkout): dependencies, build into .next-build, migrations, demo
# ---------------------------------------------------------------------------------------------------------------
app_steps() {
  load_env_file "$ENV_FILE"
  cd "$ONE_REPO"
  find_pnpm
  if [ "$SKIP_DEPS" = 0 ]; then
    log "installing dependencies (${PNPM[*]} install --frozen-lockfile)"
    "${PNPM[@]}" install --frozen-lockfile
  fi
  if [ "$SKIP_BUILD" = 0 ]; then
    log "building the app into apps/web/.next-build (takes a few minutes)"
    local ws=""; [ "${ONE_SERVER:-ws}" = ws ] && ws=1
    ( cd apps/web && rm -rf .next-build && NODE_ENV=production ONE_DIST_DIR=.next-build NEXT_PUBLIC_ONE_REALTIME_WS="$ws" \
        node node_modules/next/dist/bin/next build )
  fi
  if [ "$SKIP_MIGRATE" = 0 ]; then
    log "applying database migrations"
    node scripts/migrate.mjs
  fi
  if [ "$DEMO" = 1 ]; then demo_seed; fi
}

# Demo data: start a temporary server with the test tools on, call the seed endpoint, stop it.
demo_seed() {
  local web="$ONE_REPO/apps/web" dist port pid pwfile
  dist=.next-build; [ -d "$web/$dist" ] || dist=.next-live
  [ -d "$web/$dist" ] || die "--demo needs a build (apps/web/.next-build or .next-live)"
  port="${ONE_SEED_PORT:-$(( ${ONE_PORT:-3177} + 100 ))}"
  pwfile="$(dirname "$ENV_FILE")/demo-password"
  if [ -z "${ONE_DEMO_PASSWORD:-}" ]; then
    if [ -f "$pwfile" ]; then ONE_DEMO_PASSWORD="$(cat "$pwfile")"
    else ONE_DEMO_PASSWORD="$(rand_hex | cut -c1-20)"; (umask 077; printf '%s\n' "$ONE_DEMO_PASSWORD" > "$pwfile"); fi
  fi
  export ONE_DEMO_PASSWORD
  log "loading the demo workspace (temporary server on 127.0.0.1:$port)"
  ( cd "$web" && exec env ONE_DEV_TOOLS=true ONE_NOINDEX=true ONE_DIST_DIR="$dist" NODE_ENV=production HOST=127.0.0.1 PORT="$port" \
      ONE_APP_URL="http://127.0.0.1:$port" node node_modules/next/dist/bin/next start -H 127.0.0.1 -p "$port" ) >/dev/null 2>&1 &
  pid=$!
  if ! wait_healthy "http://127.0.0.1:$port" 120; then kill "$pid" 2>/dev/null || true; die "temporary server did not become healthy"; fi
  local rc=0
  # Bounded: a stuck seed request must fail the install, not hang it (ONE_SEED_TIMEOUT seconds, default 300).
  ONE_SEED_URL="http://127.0.0.1:$port" timeout "${ONE_SEED_TIMEOUT:-300}" node "$ONE_REPO/scripts/seed.mjs" >/dev/null || rc=$?
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
  [ "$rc" = 124 ] && die "demo seed timed out after ${ONE_SEED_TIMEOUT:-300}s (the app is installed; rerun with --demo to retry, or skip --demo)"
  [ "$rc" = 0 ] || die "demo seed failed"
  log "demo workspace ready at /w/demo; accounts demo-owner@example.com and demo-member@example.com"
  if [ -f "$pwfile" ]; then log "demo password is in $pwfile (mode 0600)"; fi
}

if [ "$APP_STEPS" = 1 ]; then app_steps; exit 0; fi

# ---------------------------------------------------------------------------------------------------------------
# 1. Checks
# ---------------------------------------------------------------------------------------------------------------
[ -f "$ONE_REPO/package.json" ] && [ -d "$ONE_REPO/apps/web" ] || die "not a One checkout: $ONE_REPO (use --repo)"
command -v node >/dev/null 2>&1 || die "Node.js not found (need 22.9 or newer)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=9)?0:1)' \
  || die "Node.js $(node -v) is too old (need 22.9 or newer)"
for t in psql pg_dump pg_restore curl; do command -v "$t" >/dev/null 2>&1 || die "$t not found (install the Postgres client tools and curl, or set ONE_PG_BIN)"; done
find_pnpm; log "node $(node -v), package manager: ${PNPM[*]}"

if [ "$SCOPE" = system ]; then
  [ "$(id -u)" = 0 ] || die "--system needs root (or use --user)"
  SVC_USER="${SVC_USER:-$(stat -c %U "$ONE_REPO")}"
  [ "$SVC_USER" != root ] || die "One must not run as root: pass --service-user (an account that owns $ONE_REPO)"
  id "$SVC_USER" >/dev/null 2>&1 || die "no such user: $SVC_USER"
fi

# ---------------------------------------------------------------------------------------------------------------
# 2. Env file
# ---------------------------------------------------------------------------------------------------------------
NEW_ENV=0
if [ -f "$ENV_FILE" ]; then
  log "using existing env file $ENV_FILE"
else
  log "writing env file $ENV_FILE"
  mkdir -p "$(dirname "$ENV_FILE")"; chmod 700 "$(dirname "$ENV_FILE")"
  (umask 077; cp "$ONE_SELFHOST_DIR/one.env.example" "$ENV_FILE")
  db_host="${ONE_DB_HOST:-127.0.0.1}"; db_port="${ONE_DB_PORT:-5432}"; db_name="${ONE_DB_NAME:-one}"; db_user="${ONE_DB_USER:-one}"
  db_pass="${ONE_DB_PASSWORD:-$(rand_hex)}"; port="${ONE_PORT:-3177}"
  valid_ident "$db_name" && valid_ident "$db_user" || die "ONE_DB_NAME / ONE_DB_USER: use lower-case letters, digits and _"
  if [ "$SCOPE" = system ]; then backup_dir="${ONE_BACKUP_DIR:-/var/backups/one}"; else backup_dir="${ONE_BACKUP_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/one/backups}"; fi
  url="postgres://$db_user:$(urlenc "$db_pass")@$db_host:$db_port/$db_name"
  ssl="${ONE_DB_SSL:-}"; if [ -z "$ssl" ]; then case "$db_host" in 127.0.0.1|localhost|::1) ssl=disable ;; *) ssl=require ;; esac; fi
  for kv in "ONE_APP_URL=${ONE_APP_URL:-http://localhost:$port}" "ONE_SECRET_KEY=$(rand_hex)" "CRON_SECRET=$(rand_hex)" \
            "ONE_DB_HOST=$db_host" "ONE_DB_PORT=$db_port" "ONE_DB_NAME=$db_name" "ONE_DB_USER=$db_user" "ONE_DB_PASSWORD=$db_pass" \
            "ONE_DATABASE_URL=$url" "ONE_MIGRATION_URL=$url" "ONE_DB_SSL=$ssl" "ONE_HOST=${ONE_HOST:-127.0.0.1}" "ONE_PORT=$port" \
            "ONE_BACKUP_DIR=$backup_dir" "ONE_REPO=$ONE_REPO" "ONE_SYSTEMD_SCOPE=$SCOPE" "ONE_PG_BIN=${ONE_PG_BIN:-}"; do
    set_kv "$ENV_FILE" "${kv%%=*}" "${kv#*=}"
  done
  [ "$SCOPE" = system ] && chown "$SVC_USER" "$ENV_FILE"
  NEW_ENV=1
fi
load_env_file "$ENV_FILE"
mkdir -p "$ONE_BACKUP_DIR"; chmod 700 "$ONE_BACKUP_DIR"
[ "$SCOPE" = system ] && chown "$SVC_USER" "$ONE_BACKUP_DIR"

# ---------------------------------------------------------------------------------------------------------------
# 3. Database
# ---------------------------------------------------------------------------------------------------------------
if [ "$SKIP_DB" = 0 ]; then
  valid_ident "$ONE_DB_NAME" && valid_ident "$ONE_DB_USER" || die "ONE_DB_NAME / ONE_DB_USER: use lower-case letters, digits and _"
  [[ "$ONE_DB_PASSWORD" != *"'"* ]] || die "ONE_DB_PASSWORD must not contain a single quote"
  v="$(admin_psql -c 'show server_version_num')" || die "cannot connect to Postgres as an administrator (see --help)"
  [ "$v" -ge 160000 ] || die "Postgres server $v is too old (need 16 or newer)"
  log "Postgres server $v: creating roles and database $ONE_DB_NAME (owner $ONE_DB_USER)"
  admin_psql -f "$ONE_SELFHOST_DIR/sql/roles.sql"
  # The app role owns the One schemas, bypasses row-level security for core's privileged queries, switches to
  # one_app for tenant transactions, and may create the scratch database used by the restore test.
  {
    printf "select format('create role %%I login password %%L', '%s', '%s') where not exists (select 1 from pg_roles where rolname = '%s')\n\\gexec\n" \
      "$ONE_DB_USER" "$ONE_DB_PASSWORD" "$ONE_DB_USER"
    [ "$NEW_ENV" = 1 ] && printf "alter role \"%s\" with login password '%s';\n" "$ONE_DB_USER" "$ONE_DB_PASSWORD"
    printf 'alter role "%s" with nosuperuser bypassrls createdb;\n' "$ONE_DB_USER"
    printf 'grant one_app to "%s" with admin true, set true, inherit false;\n' "$ONE_DB_USER"
    printf "select format('create database %%I owner %%I', '%s', '%s') where not exists (select 1 from pg_database where datname = '%s')\n\\gexec\n" \
      "$ONE_DB_NAME" "$ONE_DB_USER" "$ONE_DB_NAME"
    printf 'revoke all on database "%s" from public;\n' "$ONE_DB_NAME"
  } | admin_psql >/dev/null
  db_psql -d "$ONE_DB_NAME" -c 'select 1' >/dev/null || die "the app role cannot log in to $ONE_DB_NAME at $ONE_DB_HOST:$ONE_DB_PORT (check pg_hba.conf allows password logins from this host)"
fi

# ---------------------------------------------------------------------------------------------------------------
# 4-5. Dependencies, build, migrations, demo (as the account that owns the checkout)
# ---------------------------------------------------------------------------------------------------------------
pass=(--env-file "$ENV_FILE" --repo "$ONE_REPO")
[ "$SKIP_DEPS" = 1 ] && pass+=(--skip-deps); [ "$SKIP_BUILD" = 1 ] && pass+=(--skip-build)
[ "$SKIP_MIGRATE" = 1 ] && pass+=(--skip-migrate); [ "$DEMO" = 1 ] && pass+=(--demo)
if [ "$SCOPE" = system ]; then
  home="$(getent passwd "$SVC_USER" | cut -d: -f6)"
  (cd / && runuser -u "$SVC_USER" -- env PATH="$PATH" HOME="$home" ONE_DEMO_PASSWORD="${ONE_DEMO_PASSWORD:-}" bash "$SELF" --app-steps "${pass[@]}")
else
  bash "$SELF" --app-steps "${pass[@]}"
fi

# ---------------------------------------------------------------------------------------------------------------
# 6. systemd units
# ---------------------------------------------------------------------------------------------------------------
render_units() {
  local out="$1" f t node_dir user_line wanted hardening
  node_dir="$(dirname "$(command -v node)")"
  if [ "$SCOPE" = system ]; then
    user_line="User=$SVC_USER"; wanted=multi-user.target
    hardening=$'NoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=full'
  else
    user_line=""; wanted=default.target; hardening="NoNewPrivileges=true"
  fi
  mkdir -p "$out"
  for f in "$ONE_SELFHOST_DIR"/systemd/*.in; do
    t="$(cat "$f")"
    t="${t//@ONE_REPO@/$ONE_REPO}"; t="${t//@SELFHOST_DIR@/$ONE_SELFHOST_DIR}"; t="${t//@ENV_FILE@/$ENV_FILE}"
    t="${t//@PATH@/$node_dir:${ONE_PG_BIN:+$ONE_PG_BIN:}/usr/local/bin:/usr/bin:/bin}"
    t="${t//@USER_LINE@/$user_line}"; t="${t//@WANTED_BY@/$wanted}"; t="${t//@HARDENING@/$hardening}"
    printf '%s\n' "$t" > "$out/$(basename "${f%.in}")"
  done
}

swap_build() {   # .next-build -> .next-live (previous build kept as .next-prev for a quick rollback)
  local web="$ONE_REPO/apps/web"
  [ -d "$web/.next-build" ] || return 0
  rm -rf "$web/.next-prev"
  [ -d "$web/.next-live" ] && mv "$web/.next-live" "$web/.next-prev"
  mv "$web/.next-build" "$web/.next-live"
}

if [ -n "$RENDER_DIR" ]; then
  render_units "$RENDER_DIR"; swap_build
  log "units written to $RENDER_DIR (not installed)"; exit 0
fi
if [ "$NO_UNITS" = 1 ]; then
  swap_build
  log "done. Start the server with: ONE_ENV_FILE=$ENV_FILE $ONE_SELFHOST_DIR/run-server.sh"; exit 0
fi
command -v systemctl >/dev/null 2>&1 || die "systemctl not found: use --no-units and supervise selfhost/run-server.sh yourself"
if [ "$SCOPE" = system ]; then unit_dir=/etc/systemd/system; else unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; fi
render_units "$unit_dir"
sc daemon-reload
running=0; sc -q is-active one.service 2>/dev/null && running=1
[ "$running" = 1 ] && sc stop one.service
swap_build
sc enable one.service one-cron.timer one-backup.timer >/dev/null
if [ "$NO_START" = 1 ]; then log "units installed in $unit_dir (not started)"; exit 0; fi
sc start one.service one-cron.timer one-backup.timer
if [ "$SCOPE" = user ] && command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
  warn "user units stop when you log out. To keep One running: sudo loginctl enable-linger $(id -un)"
fi

# ---------------------------------------------------------------------------------------------------------------
# 7. Health
# ---------------------------------------------------------------------------------------------------------------
if wait_healthy "http://${ONE_HOST:-127.0.0.1}:${ONE_PORT:-3177}" 120; then
  log "One is running on http://${ONE_HOST:-127.0.0.1}:${ONE_PORT:-3177} (public URL: $ONE_APP_URL)"
  log "next: put a TLS reverse proxy in front (selfhost/proxy/), then open $ONE_APP_URL and create your account"
else
  die "the server did not answer /api/health within 120 s; see: $( [ "$SCOPE" = system ] && echo journalctl -u one || echo journalctl --user -u one )"
fi
