#!/usr/bin/env bash
# install_box.sh — runs ON the box as root (copied to /root/box-install/payload and invoked there).
# Idempotent: re-running = update (role files refreshed, NOTES/walls/outputs kept).
#
# Inputs (in /root/box-install/):
#   box.env           BOX_ID BOX_NAME BOX_DOMAIN LE_EMAIL CLAUDE_VERSION SUBROOTS WITH_BROWSER
#                     BOX_MAX_CONCURRENT BOX_MODEL_COORDINATOR BOX_MODEL_SUBROOT
#   admin_keys.pub    SSH public keys allowed to administer this box (the box administrator only)
#   anthropic_key     (first install / rotation only) the Anthropic API key this box uses.
#                     Only box-keyproxy can read it; shredded after use.
#   node.tar.xz       Node runtime (sha256-pinned by bootstrap)
#   payload/          this bundle (MANIFEST.sha256 verified below)
set -euo pipefail
umask 022
IN=/root/box-install
P="$IN/payload"
LOG="$IN/install.log"
exec > >(tee -a "$LOG") 2>&1
step() { echo; echo "=== [$(date -u +%H:%M:%SZ)] $*"; }
die() { echo "FATAL: $*" >&2; exit 1; }

# shellcheck disable=SC1091
source "$IN/box.env"
: "${BOX_ID:?}" "${BOX_NAME:?}" "${BOX_DOMAIN:?}" "${LE_EMAIL:?}" "${CLAUDE_VERSION:?}"
SUBROOTS="${SUBROOTS:-sales-marketing,site-builder,app-builder,visual-qa,analyst}"
WITH_BROWSER="${WITH_BROWSER:-1}"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.64.1}"

step "P0 preflight"
[[ $EUID -eq 0 ]] || die "must run as root"
grep -q 'VERSION_ID="12"' /etc/os-release || die "Debian 12 required"
grep -qw sse4_2 /proc/cpuinfo || die "CPU lacks SSE4.2 — enable host CPU passthrough in your VPS provider's panel, reboot, re-run (Claude Code needs it)"
mem_mb=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo); echo "RAM ${mem_mb} MB"
(( mem_mb >= 1800 )) || die "need >= 2 GB RAM"
# Some VPS images leave the hostname out of /etc/hosts; sudo then warns "unable to resolve host" on every call.
getent hosts "$(hostname)" >/dev/null || echo "127.0.1.1 $(hostname)" >> /etc/hosts
(cd "$P" && sha256sum --quiet -c MANIFEST.sha256) || die "payload checksum mismatch"
[[ -s "$IN/admin_keys.pub" ]] || die "admin_keys.pub missing (would lock us out)"

step "P1 packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get -y -q install ca-certificates curl git jq python3 nginx certbot python3-certbot-nginx ufw fail2ban postgresql-client \
  unattended-upgrades xz-utils rsync tar sudo openssh-server
systemctl enable --now unattended-upgrades fail2ban >/dev/null

step "P2 swap (OOM guard)"
if [[ -z "$(swapon --show --noheadings)" ]]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
swapon --show

step "P3 SSH hardening (admin keys only)"
install -d -m 700 /root/.ssh
cat "$IN/admin_keys.pub" > /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
cat > /etc/ssh/sshd_config.d/10-box.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
MaxAuthTries 4
EOF
# Some provider images ship an sshd_config without the Include line, so the drop-in above would be
# ignored (and their own "PasswordAuthentication yes / PermitRootLogin yes" would stand). sshd uses the
# first value it sees, so the Include must come before any of the image's own settings.
if ! grep -qE '^\s*Include\s+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config; then
  sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
fi
sshd -t && systemctl reload ssh
SSHD_EFFECTIVE=$(sshd -T)  # captured first: grep -q on a pipe + pipefail = false failure via SIGPIPE
grep -qx 'passwordauthentication no' <<<"$SSHD_EFFECTIVE" || die "sshd still allows password login after hardening"

step "P4 firewall"
ufw --force default deny incoming >/dev/null; ufw --force default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null; ufw status | head -8

step "P5 users + boundary directories"
getent group boxshare >/dev/null || groupadd boxshare
id swarm   >/dev/null 2>&1 || useradd -m -d /home/swarm -s /bin/bash -G boxshare swarm
id boxmcp  >/dev/null 2>&1 || useradd -r -m -d /var/lib/box-mcp -s /usr/sbin/nologin -G boxshare boxmcp
id boxsync >/dev/null 2>&1 || useradd -r -m -d /var/lib/boxsync -s /usr/sbin/nologin -G boxshare boxsync
# boxkey: sole holder of the model API key (box-keyproxy). Not in boxshare: it cannot see client data.
id boxkey  >/dev/null 2>&1 || useradd -r -m -d /var/lib/box-keyproxy -s /usr/sbin/nologin boxkey
install -d -o root -g boxshare -m 0750 /srv/box
for d in inbox requests outputs uploads state credentials; do install -d -o root -g boxshare -m 2770 "/srv/box/$d"; done
chmod 700 /var/lib/box-mcp /var/lib/boxsync /home/swarm
install -d -o boxmcp -g boxmcp -m 700 /var/lib/box-mcp/exports
chown boxkey:boxkey /var/lib/box-keyproxy; chmod 700 /var/lib/box-keyproxy
# box-credit/: written only by boxkey, readable by the swarm + MCP server (they cannot alter the balance)
install -d -o boxkey -g boxshare -m 0755 /var/lib/box-credit   # outside /srv/box (boxkey is not in boxshare)
# managed infra (Vercel projects / Supabase DBs provisioned for THIS box, each credential scoped to one project):
# written only by root (the box administrator); readable by the swarm (to use) and boxsync (its leak guard blocks
# the secret values). Not boxmcp: the client never sees these credentials, only what the swarm builds with them.
getent group boxinfra >/dev/null || groupadd boxinfra
usermod -aG boxinfra swarm; usermod -aG boxinfra boxsync
install -d -o root -g boxinfra -m 0750 /etc/box/infra /etc/box/infra/vercel /etc/box/infra/supabase

step "P6 Node runtime"
if [[ ! -x /usr/local/bin/node ]] || [[ "$(/usr/local/bin/node --version)" != "$(cat "$IN/node.version")" ]]; then
  tar -xJf "$IN/node.tar.xz" -C /usr/local --strip-components=1 --no-same-owner
fi
/usr/local/bin/node --version

step "P7 payload -> /opt/box (root-owned code)"
rsync -a --delete --chown=root:root --exclude install_box.sh --exclude seedling "$P/" /opt/box/
install -d -m 755 /opt/box/bin
ln -sf /opt/box/dispatcher/delegate /opt/box/bin/delegate
ln -sf /opt/box/dispatcher/spawn-subroot /opt/box/bin/spawn-subroot
ln -sf /opt/box/dispatcher/request-infra /opt/box/bin/request-infra
ln -sf /opt/box/dispatcher/work-plan /opt/box/bin/work-plan
ln -sf /opt/box/dispatcher/subagent-gate /opt/box/bin/subagent-gate
ln -sf /opt/box/dispatcher/standing-gate /opt/box/bin/standing-gate
chmod 644 /opt/box/keyproxy/*
chmod 755 /opt/box/dispatcher/*.py /opt/box/dispatcher/standing-seal /opt/box/dispatcher/delegate /opt/box/dispatcher/spawn-subroot /opt/box/dispatcher/request-infra \
  /opt/box/dispatcher/work-plan /opt/box/dispatcher/subagent-gate /opt/box/dispatcher/standing-gate /opt/box/sync/*.sh /opt/box/fingerprint/*.py
# helper (sub-agent) harness settings: arm reference|prose|single, width_cap = helpers running at once under one role.
# Test cells may change this file; production default below.
install -d -m 755 /etc/box
[[ -f /etc/box/harness.json ]] || cp /opt/box/dispatcher/harness_defaults.json /etc/box/harness.json
chmod 644 /etc/box/harness.json

step "P8 seedling team (coordinator + sub-roots: $SUBROOTS)"
ORG=/home/swarm/team
# Standing rule files are root-owned and read-only to the swarm, so no run on any agent harness can change them.
# Root never writes into the team folder by path (the swarm could have left links there): the rules are prepared in a
# root-only staging folder and written by standing-seal through file descriptors (no link followed); folders the swarm
# owns are created by the swarm user itself. Administrators edit with `standing-seal edit <path>`; new roles are sealed
# on creation (box-standing-seal.path) and every minute (timer). Also seals the swarm's home and ~/.claude.
# /var/lib/box-seal: 0711 so the dispatcher can read journal/edits.jsonl (the record of administrator edits); the
# aside/, retired/ and stage folders inside stay root 0700
install -d -o root -g root -m 711 /var/lib/box-seal
install -d -o root -g root -m 755 /var/lib/box-seal/journal
STAGE=$(mktemp -d /var/lib/box-seal/stage.XXXXXX)
install -d -m 700 "$STAGE/handbook" "$STAGE/roles"
cp "$P/seedling/team/CLAUDE.md" "$STAGE/CLAUDE.md"; cp "$P"/seedling/team/handbook/*.md "$STAGE/handbook/"
for r in coordinator ${SUBROOTS//,/ }; do
  src="$P/seedling/team/roles/$r"; [[ -d "$src" ]] || die "unknown sub-root template '$r'"
  install -d -m 700 "$STAGE/roles/$r"; cp "$src/CLAUDE.md" "$src/role.json" "$src/NOTES.md" "$STAGE/roles/$r/"
done
# floor numbers rendered from the effective config (one source: harness_defaults.json / harness.json); attest checks
FLOOR=$(BOX_ROLE= /opt/box/dispatcher/work-plan --show-config)
sed -i -e "s/__FLOOR_UNIT_MIN__/$(jq -r '.floor.unit_min' <<<"$FLOOR")/g" -e "s/__FLOOR_TOTAL_MIN__/$(jq -r '.floor.total_min' <<<"$FLOOR")/g" "$STAGE"/handbook/*.md
sed -i "s/__PLAYWRIGHT_VERSION__/$PLAYWRIGHT_VERSION/g" "$STAGE/CLAUDE.md"
PRELOAD="coordinator,${SUBROOTS}"
/usr/bin/python3 /opt/box/dispatcher/standing-seal populate --stage "$STAGE" --roles "$PRELOAD" --org "$ORG" --home /home/swarm \
  --home-template /opt/box/dispatcher/harness_files/home >/dev/null \
  || die "standing files could not be written"
rm -rf "$STAGE"
sudo -u swarm install -d -m 700 "$ORG/walls" "$ORG/logs" "$ORG/state" "$ORG/fingerprints" "$ORG/infra" "$ORG/infra/requests"
# remove preload roles no longer selected (keep their notes); roles the swarm spawned are never touched. They go to a
# root-only folder outside every folder the swarm can write; every role folder is root-owned at this point.
for d in "$ORG"/roles/*/; do r=$(basename "$d"); [[ "$r" == coordinator || ",$SUBROOTS," == *",$r,"* ]] && continue
  [[ -L "${d%/}" ]] && continue
  grep -q '"spawned_by"' "$d/role.json" 2>/dev/null && continue
  install -d -o root -g root -m 700 /var/lib/box-seal/retired
  mv -T "${d%/}" "/var/lib/box-seal/retired/$r.$(date -u +%Y%m%dT%H%M%SZ)"; done
/usr/bin/python3 /opt/box/dispatcher/standing-seal --org "$ORG" --home /home/swarm --home-template /opt/box/dispatcher/harness_files/home >/dev/null
/usr/bin/python3 /opt/box/dispatcher/standing-seal check --org "$ORG" --home /home/swarm --home-template /opt/box/dispatcher/harness_files/home >/dev/null \
  || die "standing files could not be sealed"
ln -sf /opt/box/dispatcher/standing-seal /usr/local/sbin/standing-seal

step "P9 Claude Code $CLAUDE_VERSION (user swarm)"
# From a pinned artefact, never `curl | bash`: the administrator stages the Claude Code binary for CLAUDE_VERSION
# (scripts/stage_install.sh --claude-binary FILE) and box.env names its sha256 (CLAUDE_SHA256); the installer checks
# it and installs a root-owned copy that BOX_CLAUDE_BIN points at. The swarm cannot replace the binary it runs.
CLAUDE_BIN_ROOT="/opt/box-claude/$CLAUDE_VERSION/claude"
if [[ ! -x "$CLAUDE_BIN_ROOT" ]] || [[ "$(sha256sum "$CLAUDE_BIN_ROOT" | cut -d' ' -f1)" != "${CLAUDE_SHA256:-}" ]]; then
  [[ "${CLAUDE_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || die "box.env needs CLAUDE_SHA256 (sha256 of the Claude Code $CLAUDE_VERSION binary)"
  [[ -s "$IN/claude.bin" ]] || die "stage the Claude Code $CLAUDE_VERSION binary (scripts/stage_install.sh --claude-binary FILE)"
  [[ "$(sha256sum "$IN/claude.bin" | cut -d' ' -f1)" == "$CLAUDE_SHA256" ]] || die "staged Claude Code binary does not match CLAUDE_SHA256"
  install -d -o root -g root -m 755 /opt/box-claude "/opt/box-claude/$CLAUDE_VERSION"
  install -o root -g root -m 755 "$IN/claude.bin" "$CLAUDE_BIN_ROOT"
fi
[[ "$("$CLAUDE_BIN_ROOT" --version 2>/dev/null | awk '{print $1}')" == "$CLAUDE_VERSION" ]] || die "Claude Code binary does not report $CLAUDE_VERSION"
chmod 755 /opt/box-claude "/opt/box-claude/$CLAUDE_VERSION"
# ~/.claude: root-owned (no user CLAUDE.md, agents, commands, skills, hooks the swarm could write); settings root 0644;
# standing-seal makes only Claude Code's state folders (projects/ = sessions, caches) swarm-owned
install -d -o root -g swarm -m 750 /home/swarm/.claude
[[ -L /home/swarm/.claude/settings.json ]] && rm -f /home/swarm/.claude/settings.json
printf '%s\n' '{"env":{"DISABLE_AUTOUPDATER":"1","DISABLE_TELEMETRY":"1","DISABLE_ERROR_REPORTING":"1","CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1"},"autoMemoryEnabled":false}' \
  > /home/swarm/.claude/settings.json.new
install -o root -g swarm -m 644 /home/swarm/.claude/settings.json.new /home/swarm/.claude/settings.json; rm -f /home/swarm/.claude/settings.json.new
# helper launch hook in root-owned managed settings (the swarm cannot edit or override it); the dispatcher's
# session-log check catches any launch the hook did not record
install -d -m 755 /etc/claude-code
cat > /etc/claude-code/managed-settings.json <<'EOF'
{"autoMemoryEnabled":false,
 "hooks":{"PreToolUse":[{"matcher":"Agent|Task","hooks":[{"type":"command","command":"/opt/box/bin/subagent-gate pre","timeout":20}]},
                        {"matcher":"Write|Edit|MultiEdit|NotebookEdit","hooks":[{"type":"command","command":"/opt/box/bin/standing-gate","timeout":20}]}],
          "PostToolUse":[{"matcher":"Agent|Task","hooks":[{"type":"command","command":"/opt/box/bin/subagent-gate post","timeout":20}]}]}}
EOF
chmod 644 /etc/claude-code/managed-settings.json
T_HOME=$(sudo -u swarm mktemp -d); sudo -u swarm env HOME="$T_HOME" "$CLAUDE_BIN_ROOT" --version; rm -rf "$T_HOME"

if [[ "$WITH_BROWSER" == 1 ]]; then
  step "P9b headless browser for visual QA (playwright $PLAYWRIGHT_VERSION)"
  PATH=/usr/local/bin:$PATH npx -y "playwright@$PLAYWRIGHT_VERSION" install-deps chromium >/dev/null
  # cd ~ first: sudo keeps root's cwd (/root), which swarm cannot enter, and npx then fails with EACCES
  sudo -u swarm -H bash -c "cd ~ && PATH=/usr/local/bin:/usr/bin:/bin npx -y playwright@$PLAYWRIGHT_VERSION install chromium >/dev/null"
  # visual-check (design handbook section 7): its own folder, because P7's rsync --delete owns /opt/box
  install -d -m 755 /opt/box-visual-check
  install -m 644 /opt/box/visual-check/visual-check.mjs /opt/box-visual-check/visual-check.mjs
  if [[ "$(jq -r .version /opt/box-visual-check/node_modules/playwright-core/package.json 2>/dev/null)" != "$PLAYWRIGHT_VERSION" ]]; then
    (cd /opt/box-visual-check && PATH=/usr/local/bin:$PATH npm install --no-save --no-audit --no-fund --silent "playwright-core@$PLAYWRIGHT_VERSION" >/dev/null)
  fi
  printf '#!/bin/sh\nexec /usr/local/bin/node /opt/box-visual-check/visual-check.mjs "$@"\n' > /opt/box/bin/visual-check
  chmod 755 /opt/box/bin/visual-check
fi

step "P10 config + secrets"
install -d -m 755 /etc/box
if [[ -s "$IN/anthropic_key" ]]; then KEY=$(tr -d '\r\n ' < "$IN/anthropic_key"); else
  KEY=$(grep -s '^ANTHROPIC_API_KEY=' /etc/box/keyproxy.env | cut -d= -f2- || true); fi
# migration: an older install kept the key in swarm.env (swarm-readable) — move it to the proxy
[[ "$KEY" == sk-ant-* ]] || KEY=$(grep -s '^ANTHROPIC_API_KEY=sk-ant-' /etc/box/swarm.env | cut -d= -f2- || true)
# other agent harnesses (docs/HARNESSES.md): provider keys for the proxy + which harness runs which role. With a
# provider file staged, an Anthropic key is optional (a box can run entirely on other providers or open-weight models).
[[ "$KEY" == sk-ant-* ]] || [[ -s "$IN/keyproxy_providers.json" || -s /etc/box/keyproxy-providers.json ]] || \
  die "no Anthropic API key (put the key for this box in $IN/anthropic_key, or stage keyproxy_providers.json)"
[[ "$KEY" == sk-ant-* ]] || KEY=""
# model id per role (box.env BOX_MODEL_COORDINATOR / BOX_MODEL_SUBROOT); empty = Claude Code's own default model
MODEL_DEFAULT=
# ~1.5 GB per concurrent agent run after 2 GB for the OS + services; 2..8
AUTO_CONCURRENCY=$(( (mem_mb - 2048) / 1536 )); (( AUTO_CONCURRENCY < 2 )) && AUTO_CONCURRENCY=2; (( AUTO_CONCURRENCY > 8 )) && AUTO_CONCURRENCY=8
umask 027
cat > /etc/box/keyproxy.env <<EOF
ANTHROPIC_API_KEY=$KEY
KEYPROXY_PORT=3200
KEYPROXY_STATE=/var/lib/box-keyproxy
KEYPROXY_PUBLISH=/var/lib/box-credit
EOF
# extra provider keys (OPENAI_API_KEY=..., GEMINI_API_KEY=..., the variables named by key_env in the providers file):
# NAME=value lines only, kept with the proxy, never in swarm.env. A re-run without the staged file keeps the old ones.
if [[ -s "$IN/provider_keys.env" ]]; then
  ! grep -vE '^[[:space:]]*(#|$)' "$IN/provider_keys.env" | grep -qvE '^[A-Z][A-Z0-9_]*=[^[:space:]]+$' || die "provider_keys.env: NAME=value lines only"
  # only key variables the proxy uses: OPENAI_API_KEY, GEMINI_API_KEY and the key_env names in the providers file
  # (never NODE_OPTIONS, HTTPS_PROXY, NODE_EXTRA_CA_CERTS or anything else that would change the proxy itself)
  PF="$IN/keyproxy_providers.json"; [[ -s "$PF" ]] || PF=/etc/box/keyproxy-providers.json
  ALLOWED="OPENAI_API_KEY GEMINI_API_KEY $( [[ -s "$PF" ]] && jq -r '.open // {} | to_entries[] | .value.key_env // empty' "$PF" | tr '\n' ' ')"
  : > /etc/box/keyproxy-provider-keys.env
  while IFS= read -r line; do
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    n="${line%%=*}"
    [[ " $ALLOWED " == *" $n "* ]] || die "provider_keys.env: $n is not a key the proxy uses (allowed: $ALLOWED)"
    printf '%s\n' "$line" >> /etc/box/keyproxy-provider-keys.env
  done < "$IN/provider_keys.env"
  chown root:boxkey /etc/box/keyproxy-provider-keys.env; chmod 640 /etc/box/keyproxy-provider-keys.env
fi
[[ -s /etc/box/keyproxy-provider-keys.env ]] && cat /etc/box/keyproxy-provider-keys.env >> /etc/box/keyproxy.env
if [[ -s "$IN/keyproxy_providers.json" ]]; then
  jq -e 'type == "object"' "$IN/keyproxy_providers.json" >/dev/null || die "keyproxy_providers.json is not a JSON object"
  install -o root -g boxkey -m 640 "$IN/keyproxy_providers.json" /etc/box/keyproxy-providers.json
fi
[[ -s /etc/box/keyproxy-providers.json ]] && echo "KEYPROXY_PROVIDERS=/etc/box/keyproxy-providers.json" >> /etc/box/keyproxy.env
# the swarm never holds the key: Claude Code talks to the local proxy with a non-secret placeholder
cat > /etc/box/swarm.env <<EOF
ANTHROPIC_BASE_URL=http://127.0.0.1:3200
ANTHROPIC_API_KEY=box-local-proxy
BOX_SHARE=/srv/box
BOX_ORG=$ORG
BOX_CLAUDE_BIN=/opt/box-claude/$CLAUDE_VERSION/claude
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
BOX_RUN_HOME=1
BOX_CLAUDE_SETTINGS=/home/swarm/.claude/settings.json
BOX_RUN_HOME_TEMPLATE=/opt/box/dispatcher/harness_files/home
BOX_MAX_CONCURRENT=${BOX_MAX_CONCURRENT:-$AUTO_CONCURRENCY}
BOX_IDLE_TIMEOUT_S=${BOX_IDLE_TIMEOUT_S:-2700}
BOX_HARD_TIMEOUT_S=${BOX_HARD_TIMEOUT_S:-0}
BOX_MAX_DEPTH=${BOX_MAX_DEPTH:-3}
BOX_MAX_CHILDREN=${BOX_MAX_CHILDREN:-5}
BOX_MAX_ROUNDS=${BOX_MAX_ROUNDS:-25}
BOX_MODEL_COORDINATOR=${BOX_MODEL_COORDINATOR:-$MODEL_DEFAULT}
BOX_MODEL_SUBROOT=${BOX_MODEL_SUBROOT:-$MODEL_DEFAULT}
DISABLE_AUTOUPDATER=1
DISABLE_TELEMETRY=1
DISABLE_ERROR_REPORTING=1
EOF
# failover: move every role to one harness (box.env BOX_HARNESS_OVERRIDE; docs/HARNESSES.md). Only when set.
if [[ -n "${BOX_HARNESS_OVERRIDE:-}" ]]; then
  [[ "$BOX_HARNESS_OVERRIDE" =~ ^(claude|codex|gemini|antigravity|open)$ ]] || die "BOX_HARNESS_OVERRIDE must be claude, codex, gemini, antigravity or open"
  echo "BOX_HARNESS_OVERRIDE=$BOX_HARNESS_OVERRIDE" >> /etc/box/swarm.env
fi
[[ "${BOX_HARNESS_OVERRIDE_ACK:-}" == admin ]] && echo "BOX_HARNESS_OVERRIDE_ACK=admin" >> /etc/box/swarm.env
cat > /etc/box/mcp.env <<EOF
BOX_PUBLIC_URL=https://$BOX_DOMAIN
BOX_NAME=$BOX_NAME
BOX_SHARE=/srv/box
BOX_MCP_STATE=/var/lib/box-mcp
BOX_MCP_PORT=3100
EOF
printf 'BOX_ID=%s\nBOX_ORG=%s\n' "$BOX_ID" "$ORG" > /etc/box/fingerprint.env
umask 022
chown root:swarm /etc/box/swarm.env /etc/box/fingerprint.env; chmod 640 /etc/box/swarm.env /etc/box/fingerprint.env
chown root:boxmcp /etc/box/mcp.env; chmod 640 /etc/box/mcp.env
chown root:boxkey /etc/box/keyproxy.env; chmod 640 /etc/box/keyproxy.env
# harness selection (root-owned, readable by the dispatcher, never writable by the swarm)
if [[ -s "$IN/harnesses.json" ]]; then
  jq -e 'type == "object"' "$IN/harnesses.json" >/dev/null || die "harnesses.json is not a JSON object"
  install -o root -g swarm -m 640 "$IN/harnesses.json" /etc/box/harnesses.json
fi
[[ -f "$IN/anthropic_key" ]] && shred -u "$IN/anthropic_key"
[[ -f "$IN/provider_keys.env" ]] && shred -u "$IN/provider_keys.env"
rm -f "$IN/claude.bin"
unset KEY

step "P11 GitHub sync identity (deploy key for the client's repo)"
install -d -o boxsync -g boxsync -m 700 /var/lib/boxsync/.ssh
[[ -f /var/lib/boxsync/.ssh/id_ed25519 ]] || sudo -u boxsync ssh-keygen -q -t ed25519 -N '' -C "seedling-$BOX_ID" -f /var/lib/boxsync/.ssh/id_ed25519
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > /var/lib/boxsync/.ssh/known_hosts
chown boxsync:boxsync /var/lib/boxsync/.ssh/known_hosts
install -o root -g boxshare -m 644 /var/lib/boxsync/.ssh/id_ed25519.pub /srv/box/state/github_deploy_key.pub

# no scheduler for the service users: cron, at and a lingering systemd --user manager would start processes outside the
# dispatcher's process tree, where the end-of-run sweep cannot reach them
printf 'root\n' > /etc/cron.allow; chown root:root /etc/cron.allow; chmod 600 /etc/cron.allow
printf 'root\n' > /etc/at.allow;   chown root:root /etc/at.allow;   chmod 600 /etc/at.allow
for u in swarm boxmcp boxsync boxkey; do
  crontab -r -u "$u" 2>/dev/null || true
  loginctl disable-linger "$u" 2>/dev/null || true
  systemctl mask "user@$(id -u "$u").service" >/dev/null 2>&1 || true
done

step "P12 services"
install -m 644 /opt/box/systemd/*.service /opt/box/systemd/*.timer /opt/box/systemd/*.path /etc/systemd/system/
systemctl daemon-reload
systemctl enable box-keyproxy box-mcp box-dispatcher box-sync.timer box-fingerprint.timer box-standing-seal.timer box-standing-seal.path >/dev/null
systemctl restart box-keyproxy
systemctl restart box-mcp box-dispatcher
systemctl start box-sync.timer box-fingerprint.timer box-standing-seal.timer box-standing-seal.path

step "P13 nginx + TLS for $BOX_DOMAIN"
rm -f /etc/nginx/sites-enabled/default
if [[ ! -f /etc/nginx/sites-available/box.conf ]] || ! grep -q "ssl_certificate" /etc/nginx/sites-available/box.conf; then
  sed "s/__BOX_DOMAIN__/$BOX_DOMAIN/g" /opt/box/nginx/box.conf.tmpl > /etc/nginx/sites-available/box.conf
fi
ln -sf /etc/nginx/sites-available/box.conf /etc/nginx/sites-enabled/box.conf
echo 'server_tokens off;' > /etc/nginx/conf.d/10-box-hardening.conf   # no version banner (applies to existing boxes too)
nginx -t && systemctl reload nginx
MYIP=$(curl -4 -fsS https://api.ipify.org || true)
# Ask a public resolver (what Let's Encrypt sees); the provider's resolver may still cache an earlier NXDOMAIN.
DNSIP=$(curl -fsS --max-time 10 -H 'accept: application/dns-json' "https://cloudflare-dns.com/dns-query?name=$BOX_DOMAIN&type=A" 2>/dev/null \
        | jq -r '[.Answer[]? | select(.type==1) | .data][0] // empty' 2>/dev/null || true)
[[ -n "$DNSIP" ]] || DNSIP=$(getent ahostsv4 "$BOX_DOMAIN" | awk 'NR==1{print $1}' || true)  # getent exits 2 while DNS has not propagated
if [[ -n "$MYIP" && "$MYIP" == "$DNSIP" ]]; then
  certbot --nginx -d "$BOX_DOMAIN" -m "$LE_EMAIL" --agree-tos -n --redirect --keep-until-expiring
else
  echo "WARN: $BOX_DOMAIN resolves to '${DNSIP:-nothing}', this box is '$MYIP' — TLS skipped; fix DNS and re-run"
fi

step "P14 operator access code + admin smoke token"
cd /opt/box/box-mcp
if [[ ! -s "$IN/ACCESS_CODE" ]]; then
  sudo -u boxmcp env BOX_MCP_STATE=/var/lib/box-mcp /usr/local/bin/node src/admin.js new-access-code > "$IN/ACCESS_CODE"
  chmod 600 "$IN/ACCESS_CODE"
fi
# After handover (a HANDED_OVER file in $IN) the administrator keeps no MCP access: the smoke token is never re-created.
if [[ ! -s "$IN/SMOKE_TOKEN" && ! -f "$IN/HANDED_OVER" ]]; then
  sudo -u boxmcp env BOX_MCP_STATE=/var/lib/box-mcp /usr/local/bin/node src/admin.js create-token admin-smoke > "$IN/SMOKE_TOKEN"
  chmod 600 "$IN/SMOKE_TOKEN"
fi
systemctl restart box-mcp

step "P15 attest"
bash /opt/box/attest_box.sh | tee "$IN/ATTEST.txt"
