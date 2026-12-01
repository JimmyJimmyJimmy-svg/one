#!/usr/bin/env bash
# attest_box.sh — ground-truth checks on the box (root). Exit 0 only if every check passes.
# Prints one PASS/FAIL line per check, then a summary. No request content is printed.
set -uo pipefail
source /root/box-install/box.env
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS+1)); }
chk() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
skip() { echo "SKIP  $*"; }

chk "cpu sse4_2" grep -qw sse4_2 /proc/cpuinfo
chk "ssh password auth off" bash -c "sshd -T | grep -qx 'passwordauthentication no'"
chk "ufw active" bash -c "ufw status | grep -q 'Status: active'"
for s in box-keyproxy box-mcp box-dispatcher nginx fail2ban; do chk "service $s active" systemctl is-active --quiet "$s"; done
for t in box-sync.timer box-fingerprint.timer; do chk "timer $t active" systemctl is-active --quiet "$t"; done
chk "claude code runs as swarm" bash -c 'B=$(grep -s ^BOX_CLAUDE_BIN= /etc/box/swarm.env | cut -d= -f2-); sudo -u swarm -H "$B" --version'
chk "claude binary root-owned (whole path)" bash -c 'B=$(grep -s ^BOX_CLAUDE_BIN= /etc/box/swarm.env | cut -d= -f2-); [[ -n "$B" && ! -L "$B" ]] || exit 1; p="$B"; while :; do [[ $(stat -c %u "$p") == 0 ]] || exit 1; m=$(stat -c %a "$p"); (( 8#$m & 8#022 )) && [[ ! -k "$p" ]] && exit 1; [[ "$p" == / ]] && break; p=$(dirname "$p"); done'
chk "~/.claude root-owned, settings only" bash -c "[[ \$(stat -c %u:%a /home/swarm/.claude) == 0:750 && \$(stat -c %u /home/swarm/.claude/settings.json) == 0 && \$(stat -c %u /home/swarm/.claude.json) == 0 && \$(ls -A /home/swarm/.claude) == settings.json ]]"
chk "visual-check renders a page as swarm" bash -c "cd /tmp && rm -rf /tmp/vc-attest && sudo -u swarm -H /opt/box/bin/visual-check --out /tmp/vc-attest 'data:text/html,<meta name=viewport content=width=device-width><h1>ok</h1>' >/dev/null; rc=\$?; ls /tmp/vc-attest/*__390__top.png >/dev/null && [ \$rc -lt 2 ]; r=\$?; rm -rf /tmp/vc-attest; exit \$r"
chk "design handbook installed"  test -s /home/swarm/team/handbook/design.md
chk "helper launch hook in managed settings (root-owned)" bash -c "[[ \$(stat -c %U /etc/claude-code/managed-settings.json) == root ]] && jq -e '([.hooks.PreToolUse[] | select(.matcher==\"Agent|Task\") | .hooks[].command] | map(test(\"subagent-gate\")) | any) and ([.hooks.PostToolUse[] | select(.matcher==\"Agent|Task\") | .hooks[].command] | map(test(\"subagent-gate\")) | any)' /etc/claude-code/managed-settings.json"
chk "helper harness config valid" bash -c "jq -e '(.arm|IN(\"reference\",\"prose\",\"single\")) and (.width_cap|type==\"number\")' /etc/box/harness.json"
chk "helper hook denies an unplanned launch" bash -c "echo '{\"session_id\":\"attest\",\"tool_use_id\":\"attest\",\"tool_name\":\"Agent\",\"tool_input\":{\"prompt\":\"x\"}}' | sudo -u swarm env BOX_WALL_ID=attest /opt/box/bin/subagent-gate pre | jq -e '.hookSpecificOutput.permissionDecision==\"deny\"'"
chk "work-plan runs as swarm" sudo -u swarm /opt/box/bin/work-plan list
chk "helper handbook installed" test -s /home/swarm/team/handbook/splitting-work.md
# sensor liveness, checked by this separate process (not by the sensors themselves)
chk "liveness: dispatcher heartbeat under 2 min old" bash -c 'for i in $(seq 15); do t=$(jq -r .updated_at /srv/box/state/heartbeat.json 2>/dev/null) && (( $(date +%s) - $(date -d "$t" +%s) < 120 )) && exit 0; sleep 1; done; exit 1'
chk "liveness: fingerprint timer ran in the last 26 h" bash -c 't=$(systemctl show box-fingerprint.timer -p LastTriggerUSec --value); [[ -z "$t" || "$t" == n/a ]] && exit 0; (( $(date +%s) - $(date -d "$t" +%s) < 93600 ))'
chk "liveness: sync timer ran in the last 30 min" bash -c 't=$(systemctl show box-sync.timer -p LastTriggerUSec --value); [[ -z "$t" || "$t" == n/a ]] && exit 0; (( $(date +%s) - $(date -d "$t" +%s) < 1800 ))'
chk "liveness: fan-out sensor recorded the last finished run" bash -c 'L=$(ls -t /home/swarm/team/logs/runs/*.jsonl 2>/dev/null | head -1); [[ -z "$L" ]] && exit 0; w=$(basename "$L" | sed -E "s/\.r[0-9]+\.a[0-9]+\.jsonl$//"); pgrep -u swarm -f "claude -p" >/dev/null && exit 0; grep -q "\"$w\"" /home/swarm/team/logs/fanout.jsonl 2>/dev/null' 
chk "standing-file gate in managed settings" jq -e '[.hooks.PreToolUse[] | select(.matcher|test("Write")) | .hooks[].command] | map(test("standing-gate")) | any' /etc/claude-code/managed-settings.json
chk "standing-file gate denies an edit of the shared rules" bash -c "echo '{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"/home/swarm/team/CLAUDE.md\",\"old_string\":\"a\",\"new_string\":\"b\"}}' | sudo -u swarm /opt/box/bin/standing-gate | jq -e '.hookSpecificOutput.permissionDecision==\"deny\"'"
chk "size floor: one source (handbook numbers = work-plan config)" bash -c "F=\$(/opt/box/dispatcher/work-plan --show-config); grep -q \"at least about \$(jq -r .floor.unit_min <<<\"\$F\") minutes of your own work, and the parts together at least about \$(jq -r .floor.total_min <<<\"\$F\")\" /home/swarm/team/handbook/splitting-work.md && ! grep -q __FLOOR_ /home/swarm/team/handbook/splitting-work.md"
chk "mcp healthz (loopback)" bash -c 'for i in $(seq 15); do curl -fsS http://127.0.0.1:3100/healthz >/dev/null && exit 0; sleep 1; done; exit 1'
chk "internal health (loopback :3101)" bash -c "curl -fsS http://127.0.0.1:3101/healthz | jq -e '.ok and (.credit_state|type==\"string\")'"
chk "internal health port not exposed" bash -c "! ss -ltn | grep -E '(0\\.0\\.0\\.0|\\*|\\[::\\]):3101\\b'"
chk "prompt fingerprint published (hashes only)" bash -c "jq -e '.hashes|length>100' /srv/box/state/prompt_shingles.json"

# --- isolation: each identity can reach only its side of the boundary
chk "boxmcp cannot read team"      bash -c "! sudo -u boxmcp ls /home/swarm/team"
chk "boxmcp cannot read swarm secrets" bash -c "! sudo -u boxmcp cat /etc/box/swarm.env"
chk "swarm cannot read oauth state"    bash -c "! sudo -u swarm ls /var/lib/box-mcp"
chk "swarm cannot read deploy key"     bash -c "! sudo -u swarm cat /var/lib/boxsync/.ssh/id_ed25519"
chk "boxsync cannot read team"     bash -c "! sudo -u boxsync ls /home/swarm/team"
# --- model key: held only by box-keyproxy (boxkey); the swarm reaches the API through it
chk "swarm cannot read model key"      bash -c "! sudo -u swarm cat /etc/box/keyproxy.env"
chk "boxmcp cannot read model key"     bash -c "! sudo -u boxmcp cat /etc/box/keyproxy.env"
chk "boxsync cannot read model key"    bash -c "! sudo -u boxsync cat /etc/box/keyproxy.env"
chk "swarm cannot read provider keys" bash -c "[[ ! -e /etc/box/keyproxy-provider-keys.env ]] || ! sudo -u swarm cat /etc/box/keyproxy-provider-keys.env"
chk "swarm cannot choose its harness"  bash -c "[[ ! -e /etc/box/harnesses.json ]] || { [[ \$(stat -c %u /etc/box/harnesses.json) == 0 ]] && ! sudo -u swarm test -w /etc/box/harnesses.json; }"
chk "no harness credential files"      bash -c "! ls /home/swarm/team/state/harness/*/.codex/auth.json /home/swarm/team/state/harness/*/.gemini/oauth_creds.json /home/swarm/team/state/harness/*/.local/share/opencode/auth.json 2>/dev/null | grep -q ."
chk "gemini settings path root-owned"   python3 -c "import os,sys; p='/opt/box/dispatcher/harness_files/gemini-settings.json'; q=p
while True:
 st=os.stat(q)
 if st.st_uid!=0 or st.st_mode&0o022: sys.exit(1)
 if q=='/': break
 q=os.path.dirname(q)"
chk "harness choice not in helper file" bash -c "[[ ! -s /etc/box/harness.json ]] || ! jq -e 'has(\"harnesses\") or has(\"override\") or has(\"default\") or has(\"reference_roles\")' /etc/box/harness.json >/dev/null"
chk "standing rule files sealed"      /usr/bin/python3 /opt/box/dispatcher/standing-seal check --org /home/swarm/team --home /home/swarm
chk "cron limited to root"            bash -c "[[ \$(stat -c %u:%a /etc/cron.allow) == 0:600 && \$(grep -v '^root\$' /etc/cron.allow | wc -l) == 0 ]] && ! ls /var/spool/cron/crontabs/swarm 2>/dev/null"
chk "swarm cannot install a crontab"   bash -c "! sudo -u swarm crontab /dev/null 2>/dev/null || { crontab -r -u swarm; false; }"
chk "at limited to root"              bash -c "[[ \$(stat -c %u:%a /etc/at.allow) == 0:600 && \$(grep -v '^root\$' /etc/at.allow | wc -l) == 0 ]]"
chk "no lingering user managers"      bash -c "for u in swarm boxmcp boxsync boxkey; do [[ -e /var/lib/systemd/linger/\$u ]] && exit 1; [[ \$(systemctl is-enabled user@\$(id -u \$u).service 2>/dev/null) == masked ]] || exit 1; done; exit 0"
chk "seal runs on change"              systemctl is-active --quiet box-standing-seal.path
chk "seal folders root-only"           bash -c "[[ \$(stat -c %u:%a /var/lib/box-seal) == 0:711 && \$(stat -c %u:%a /var/lib/box-seal/aside) == 0:700 && \$(stat -c %u /var/lib/box-seal/journal/edits.jsonl 2>/dev/null || echo 0) == 0 ]]"
chk "runs get a private home"          bash -c "grep -q '^BOX_RUN_HOME=1$' /etc/box/swarm.env"
chk "no swarm-writable folder on PATH"  bash -c "! grep -q '^Environment=PATH=.*/home/swarm' /etc/systemd/system/box-dispatcher.service"
chk "swarm home holds only sealed entries" /usr/bin/python3 /opt/box/dispatcher/standing-seal check --org /home/swarm/team --home /home/swarm --home-template /opt/box/dispatcher/harness_files/home
chk "swarm cannot write its rules"      bash -c "! sudo -u swarm test -w /home/swarm/team/CLAUDE.md && ! sudo -u swarm test -w /home/swarm/team/roles/coordinator/CLAUDE.md && ! sudo -u swarm test -w /home/swarm/team/roles/coordinator"
chk "team folder cannot be replaced"     bash -c "[[ \$(stat -c %u:%a /home/swarm) == 0:1770 ]]"
chk "standing seal timer active"        systemctl is-active --quiet box-standing-seal.timer
chk "swarm env holds no key"           bash -c "! grep -q 'sk-ant-' /etc/box/swarm.env && grep -q '^ANTHROPIC_BASE_URL=http://127.0.0.1:3200' /etc/box/swarm.env"
chk "no key readable by swarm"         bash -c "! sudo -u swarm grep -rIlE 'sk-ant-[A-Za-z0-9_-]{20,}' /etc/box /srv/box /home/swarm/team /home/swarm/.claude /var/lib/box-credit 2>/dev/null | grep -q ."
chk "keyproxy healthz"                 curl -fsS http://127.0.0.1:3200/healthz
chk "keyproxy refuses non-allow-listed APIs"  bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3200/v1/messages/batches -d '{}')\" = 403 ]"
chk "credit status published (fresh)"  bash -c "jq -e '(now - (.updated_at|sub(\"\\\\.[0-9]+Z$\";\"Z\")|fromdateiso8601)) < 180' /var/lib/box-credit/status.json"
chk "credit status readable by box-mcp"      sudo -u boxmcp test -r /var/lib/box-credit/status.json
chk "credit status readable by the swarm"     sudo -u swarm test -r /var/lib/box-credit/status.json
chk "no internals in /srv/box"         bash -c "! find /srv/box -name CLAUDE.md -o -name NOTES.md -o -name role.json | grep -q ."
# Files that must never exist on this box (e.g. the operator's own tooling copied over by mistake). The list is
# operator-side config, one "name <glob>" or "path <glob>" per line, pushed next to box.env; without it, skipped.
MARKERS=/root/box-install/attest_markers.conf
no_marker_files() {
  local expr=() kind glob
  while read -r kind glob; do
    [[ -z "$kind" || "$kind" == \#* ]] && continue
    case "$kind" in name|path) expr+=(${expr:+-o} "-$kind" "$glob");; *) return 1;; esac
  done < "$MARKERS"
  (( ${#expr[@]} )) || return 0
  ! find / -xdev \( -path /proc -o -path /sys \) -prune -o \( "${expr[@]}" \) -print 2>/dev/null | grep -q .
}
if [[ -s "$MARKERS" ]]; then chk "no marker files on box ($(grep -cvE '^\s*(#|$)' "$MARKERS") patterns)" no_marker_files
else skip "no marker files on box (no $MARKERS)"; fi

# --- public endpoint
# Pin the name to this box: tests nginx + TLS + cert without depending on the provider resolver's cache
# (it can hold an earlier NXDOMAIN for a while after the A record is created). DNS itself is checked from outside the box.
PIN="--resolve $BOX_DOMAIN:443:127.0.0.1"
export PIN
if curl -fsS $PIN "https://$BOX_DOMAIN/healthz" >/dev/null 2>&1; then
  pass "https://$BOX_DOMAIN reachable (TLS)"
  chk "oauth metadata published" bash -c "curl -fsS $PIN https://$BOX_DOMAIN/.well-known/oauth-authorization-server | jq -e .registration_endpoint"
  chk "protected-resource metadata" bash -c "curl -fsS $PIN https://$BOX_DOMAIN/.well-known/oauth-protected-resource/mcp | jq -e .authorization_servers"
  chk "mcp rejects no-token call (401)" bash -c "[ \"\$(curl -s $PIN -o /dev/null -w '%{http_code}' -X POST https://$BOX_DOMAIN/mcp -H 'content-type: application/json' -d '{}')\" = 401 ]"
  if [[ -s /root/box-install/SMOKE_TOKEN ]]; then
    TOK=$(cat /root/box-install/SMOKE_TOKEN)
    TOOLS=$(curl -fsS $PIN -X POST "https://$BOX_DOMAIN/mcp" -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' \
      -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | sed -n 's/^data: //p' | jq -r '.result.tools[].name' 2>/dev/null | sort | tr '\n' ' ')
    for t in send_request send_to_specialist read_request list_specialists request_data_export connect_github_repo usage_summary schedule_request list_schedules delivery_status; do
      [[ " $TOOLS " == *" $t "* ]] && pass "tool $t listed" || fail "tool $t listed"
    done
    TOOLTXT=$(curl -fsS $PIN -X POST "https://$BOX_DOMAIN/mcp" -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' | tr 'A-Z' 'a-z')
    if grep -qE 'coordinator|sub-root|subroot|dispatcher|heartbeat|claude-(opus|sonnet|haiku|fable)' <<<"$TOOLTXT"; then fail "client tool surface has no internal vocabulary"; else pass "client tool surface has no internal vocabulary"; fi
  else
    pass "client tool checks skipped: no smoke token on the box (after handover no admin MCP access is kept)"
  fi
  chk "public healthz is reachability only" bash -c "[ \"\$(curl -fsS $PIN https://$BOX_DOMAIN/healthz)\" = '{\"ok\":true}' ]"
else
  fail "https://$BOX_DOMAIN reachable (TLS) — fix DNS / certbot"
fi

SUBS=$(jq -r '.subroots[].slug' /srv/box/state/subroots.json 2>/dev/null | tr '\n' ' ')
[[ -n "$SUBS" ]] && pass "sub-roots published: $SUBS" || fail "sub-roots published"

echo
if (( FAILS == 0 )); then echo "ATTEST: ALL CHECKS PASSED ($(date -u +%FT%TZ))"; else echo "ATTEST: $FAILS CHECK(S) FAILED"; fi
exit $(( FAILS > 0 ))
