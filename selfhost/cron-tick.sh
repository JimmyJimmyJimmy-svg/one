#!/usr/bin/env bash
# One scheduler tick: runs due jobs, scheduled tasks and event deliveries (GET /api/core/cron).
# one-cron.timer calls it every 5 minutes. The bearer secret goes to curl on stdin, never on the command line.
set -euo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"
ENV_FILE="${ONE_ENV_FILE:-$(default_env_file "${ONE_SYSTEMD_SCOPE:-$(default_scope)}")}"
[ -r "$ENV_FILE" ] && load_env_file "$ENV_FILE"
[ -n "${CRON_SECRET:-}" ] || die "CRON_SECRET is not set"
url="http://${ONE_HOST:-127.0.0.1}:${ONE_PORT:-3177}/api/core/cron"
out="$(printf 'header = "Authorization: Bearer %s"\n' "$CRON_SECRET" | curl -sS -K - -m 70 -w ' HTTP %{http_code}' "$url")" || die "tick failed: $out"
echo "$out"
case "$out" in *" HTTP 200") ;; *) exit 1 ;; esac
