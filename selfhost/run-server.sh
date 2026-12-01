#!/usr/bin/env bash
# Run the One web server in the foreground (systemd's one.service calls this; you can also run it by hand).
#   ONE_ENV_FILE=~/.config/one/one.env selfhost/run-server.sh
# Serves the build in apps/web/.next-live on ONE_HOST:ONE_PORT (default 127.0.0.1:3177).
# ONE_SERVER=ws (default): apps/web/server-ws.mjs, Next.js plus a WebSocket transport for live updates.
# ONE_SERVER=next: plain `next start` (live updates over server-sent events).
set -euo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
[ -r "$ENV_FILE" ] && load_env_file "$ENV_FILE"
WEB="$ONE_REPO/apps/web"
export NODE_ENV=production ONE_DIST_DIR="${ONE_DIST_DIR:-.next-live}"
[ -d "$WEB/$ONE_DIST_DIR" ] || die "no build in $WEB/$ONE_DIST_DIR (run selfhost/install.sh or selfhost/upgrade.sh)"
export HOST="${ONE_HOST:-127.0.0.1}" PORT="${ONE_PORT:-3177}"
cd "$WEB"
if [ "${ONE_SERVER:-ws}" = ws ] && [ -f server-ws.mjs ]; then exec node server-ws.mjs; fi
exec node node_modules/next/dist/bin/next start -H "$HOST" -p "$PORT"
