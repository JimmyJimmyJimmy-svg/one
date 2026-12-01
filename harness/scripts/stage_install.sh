#!/usr/bin/env bash
# stage_install.sh — put everything install_box.sh needs into one folder (default /root/box-install).
# Run it ON the server, from a checkout of this repository, as root. It does not install anything.
#
#   scripts/stage_install.sh --env box.env --admin-keys admin_keys.pub --anthropic-key-file key.txt \
#       --node-tarball node-v22.x.y-linux-x64.tar.xz [--markers attest_markers.conf] [--dest /root/box-install]
#       [--harnesses harnesses.json] [--keyproxy-providers keyproxy_providers.json] [--provider-keys provider_keys.env]
#   (the last three: other agent harnesses and model providers, see docs/HARNESSES.md; with a providers file the
#    Anthropic key is optional)
#
# Then: bash /root/box-install/payload/install_box.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/root/box-install ENVF="" KEYS="" KEYFILE="" NODE="" MARKERS="" HARN="" PROV="" PKEYS="" CBIN=""
while [[ $# -gt 0 ]]; do case "$1" in
  --env) ENVF="$2"; shift 2;; --admin-keys) KEYS="$2"; shift 2;; --anthropic-key-file) KEYFILE="$2"; shift 2;;
  --node-tarball) NODE="$2"; shift 2;; --markers) MARKERS="$2"; shift 2;; --dest) DEST="$2"; shift 2;;
  --harnesses) HARN="$2"; shift 2;; --keyproxy-providers) PROV="$2"; shift 2;; --provider-keys) PKEYS="$2"; shift 2;;
  --claude-binary) CBIN="$2"; shift 2;;
  *) echo "unknown arg $1" >&2; exit 2;; esac; done
die() { echo "stage_install: $*" >&2; exit 1; }
[[ -s "$ENVF" ]] || die "--env box.env required (see docs/SELF_HOSTING.md)"
[[ -s "$KEYS" ]] || die "--admin-keys required (the SSH public keys allowed to administer the box; without them you lock yourself out)"
[[ -s "$NODE" ]] || die "--node-tarball required (node-vXX-linux-x64.tar.xz from nodejs.org; check its SHA-256 first)"
[[ "$(basename "$NODE")" =~ ^node-(v[0-9]+\.[0-9]+\.[0-9]+)-linux-x64\.tar\.xz$ ]] || die "node tarball name must be node-vX.Y.Z-linux-x64.tar.xz"
NODE_VERSION="${BASH_REMATCH[1]}"
for k in BOX_ID BOX_NAME BOX_DOMAIN LE_EMAIL CLAUDE_VERSION CLAUDE_SHA256; do grep -q "^$k=" "$ENVF" || die "box.env lacks $k"; done
[[ -s "$CBIN" ]] || die "--claude-binary required: the Claude Code binary for CLAUDE_VERSION (check its sha256 first)"
[[ "$(sha256sum "$CBIN" | cut -d' ' -f1)" == "$(grep '^CLAUDE_SHA256=' "$ENVF" | cut -d= -f2-)" ]] || die "--claude-binary does not match CLAUDE_SHA256"

umask 077
install -d -m 700 "$DEST"
rsync -a --delete --exclude '__pycache__' --exclude 'node_modules' --exclude '*.bak_*' "$HERE/payload/" "$DEST/payload/"
(cd "$DEST/payload" && find . -type f ! -name MANIFEST.sha256 -print0 | sort -z | xargs -0 sha256sum > MANIFEST.sha256)
install -m 600 "$ENVF" "$DEST/box.env"
install -m 600 "$KEYS" "$DEST/admin_keys.pub"
install -m 600 "$NODE" "$DEST/node.tar.xz"
echo "$NODE_VERSION" > "$DEST/node.version"
[[ -n "$KEYFILE" ]] && install -m 600 "$KEYFILE" "$DEST/anthropic_key"
[[ -n "$MARKERS" ]] && install -m 600 "$MARKERS" "$DEST/attest_markers.conf"
for pair in "$HARN:harnesses.json" "$PROV:keyproxy_providers.json"; do f="${pair%:*}"; [[ -n "$f" ]] || continue
  python3 -c 'import json,sys; assert isinstance(json.load(open(sys.argv[1])), dict)' "$f" || die "$f is not a JSON object"
  install -m 600 "$f" "$DEST/${pair##*:}"; done
[[ -n "$PKEYS" ]] && install -m 600 "$PKEYS" "$DEST/provider_keys.env"
install -m 600 "$CBIN" "$DEST/claude.bin"
[[ -n "$KEYFILE" || -n "$PROV" ]] || echo "stage_install: note: no --anthropic-key-file and no --keyproxy-providers; install_box.sh will stop" >&2
echo "staged in $DEST ($(find "$DEST/payload" -type f | wc -l) payload files). Next: bash $DEST/payload/install_box.sh"
