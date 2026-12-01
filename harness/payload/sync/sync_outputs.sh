#!/usr/bin/env bash
# sync_outputs.sh — push /srv/box/outputs to the operator's GitHub repo (runs as user boxsync).
#
# Outputs ONLY. The git dir lives outside the outputs tree (/var/lib/boxsync), so the
# swarm cannot touch history or the deploy key. Files the swarm never pushed but that
# exist in the remote (e.g. the client's README) are left alone: we only add/update
# our files and remove files WE previously pushed that have since been deleted.
set -uo pipefail
SHARE="${BOX_SHARE:-/srv/box}"
WT="$SHARE/outputs"
GD="${BOXSYNC_GITDIR:-/var/lib/boxsync/outputs.git}"
KEY="${BOXSYNC_KEY:-/var/lib/boxsync/.ssh/id_ed25519}"
KNOWN="${BOXSYNC_KNOWN_HOSTS:-/var/lib/boxsync/.ssh/known_hosts}"
CFG="$SHARE/state/github_config.json"
STATUS="$SHARE/state/github_status.json"
MANIFEST="$GD/swarm_synced_paths"
LOCK="${BOXSYNC_LOCK:-/tmp/boxsync.lock}"
MAX_BYTES=$((95 * 1024 * 1024))

exec 9>"$LOCK"; flock -n 9 || exit 0

status() { # state message [extra-json]
  local extra="${3:-}"; [[ -n "$extra" ]] || extra='{}'
  python3 - "$STATUS" "$1" "$2" "$extra" <<'EOF'
import json, sys, os, datetime
p, state, msg, extra = sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4])
d = {"state": state, "message": msg, "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **extra}
tmp = p + ".tmp"; open(tmp, "w").write(json.dumps(d, indent=2)); os.replace(tmp, p); os.chmod(p, 0o664)
EOF
}

[[ -f "$CFG" ]] || { status not_configured "No repository connected yet (use connect_github_repo)."; exit 0; }
REPO=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["repo"])' "$CFG")
BR=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("branch","main"))' "$CFG")
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$BR" =~ ^[A-Za-z0-9._/-]{1,100}$ ]] || { status error "Invalid repo or branch in config."; exit 1; }
URL="${BOXSYNC_REMOTE_URL:-git@github.com:${REPO}.git}"  # override only for tests

export GIT_DIR="$GD" GIT_WORK_TREE="$WT"
export GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o UserKnownHostsFile=$KNOWN -o StrictHostKeyChecking=yes -o BatchMode=yes"
export GIT_AUTHOR_NAME="Swarm" GIT_AUTHOR_EMAIL="swarm@noreply.local" GIT_COMMITTER_NAME="Swarm" GIT_COMMITTER_EMAIL="swarm@noreply.local"

mkdir -p "$WT"; cd "$WT" || exit 1
if [[ ! -d "$GD" ]]; then git init -q -b "$BR" >/dev/null; fi
git config core.quotePath false
git remote get-url origin >/dev/null 2>&1 && git remote set-url origin "$URL" || git remote add origin "$URL"
git symbolic-ref HEAD "refs/heads/$BR"

# 1. start from the remote tip so the push is a fast-forward and client files survive
if out=$(git fetch -q origin "$BR" 2>&1); then
  git update-ref "refs/heads/$BR" FETCH_HEAD
  git read-tree "refs/heads/$BR"
elif grep -qiE "couldn't find remote ref|not found in upstream" <<<"$out"; then
  : # empty repo / new branch: start orphan (or from our local branch if any)
  git rev-parse -q --verify "refs/heads/$BR" >/dev/null && git read-tree "refs/heads/$BR" || git read-tree --empty
else
  if grep -qiE "permission denied|could not read from remote|repository not found" <<<"$out"; then
    status awaiting_deploy_key "GitHub refused access. Add the deploy key to ${REPO} with write access." "{\"repo\":\"$REPO\"}"
  else
    status error "fetch failed: ${out:0:200}" "{\"repo\":\"$REPO\"}"
  fi
  exit 0
fi

# 2. leak guard: build the list of files we will publish
CREDPAT="$GD/.credpat"; : > "$CREDPAT"; chmod 600 "$CREDPAT"
for c in "$SHARE"/credentials/*; do [[ -f "$c" ]] && v=$(tr -d '\r\n' < "$c") && (( ${#v} >= 8 )) && printf '%s\n' "$v" >> "$CREDPAT"; done
# managed-infra secrets (Vercel project tokens, Supabase service keys / DB URLs); public anon keys are allowed
INFRA="${BOX_INFRA_DIR:-/etc/box/infra}"
for c in "$INFRA"/*/*.json; do [[ -r "$c" ]] && jq -r '[.token, .service_role_key, .db_url, .db_password, .secret_key] | .[] | select(. != null and (tostring|length) >= 8)' "$c" 2>/dev/null >> "$CREDPAT"; done
# encoded forms of each value (hex, URL-encoding, base64 at the three byte alignments): same as the dispatcher's encoded_forms()
python3 - "$CREDPAT" <<'PYEOF'
import base64, sys, urllib.parse
p = sys.argv[1]
vals = [l for l in open(p).read().splitlines() if l]
forms = set(vals)
for v in vals:
    b = v.encode()
    forms |= {b.hex(), b.hex().upper(), urllib.parse.quote(v, safe="")}
    for k in range(3):
        enc = base64.b64encode(b"\0" * k + b).decode()
        core = enc[4 * (1 if k else 0):4 * ((k + len(b)) // 3)]
        if len(core) >= 12:
            forms |= {core, core.replace("+", "-").replace("/", "_")}
open(p, "w").write("".join(f + "\n" for f in sorted(forms) if len(f) >= 8))
PYEOF
mapfile -d '' FILES < <(cd "$WT" && find . -type f ! -path './.git/*' ! -name '*.tmp-*' -print0 | sed -z 's#^\./##')
: > "$GD/info/exclude"
BLOCKED=()
PUBLISH=()
# Each file is read ONCE by scan_outputs.py: opened without following links and without blocking, checked to be the
# regular file the path names inside outputs/, its bytes checked (binary and UTF-16/32 text included), and exactly
# those bytes stored as a git blob. Only those blobs are staged, so the push holds exactly the checked bytes; a file
# changed, swapped for a link or created after the listing is never pushed unchecked (the next run checks it).
INDEX_INFO="$GD/.index_info"; : > "$INDEX_INFO"; : > "$GD/.blocked"; : > "$GD/.publish"; chmod 600 "$INDEX_INFO" "$GD/.blocked" "$GD/.publish"
printf '%s\0' "${FILES[@]}" | python3 "$(dirname "$0")/scan_outputs.py" "$WT" "$CREDPAT" "$MAX_BYTES" "$INDEX_INFO" "$GD/.blocked" "$GD/.publish" \
  || { status error "output check failed"; exit 1; }
mapfile -d '' BLOCKED < "$GD/.blocked"
mapfile -d '' PUBLISH < "$GD/.publish"
for b in "${BLOCKED[@]}"; do printf '/%s\n' "${b%%: *}" >> "$GD/info/exclude"; done

# 3. stage exactly the scanned blobs (never `git add .`); remove only files we previously published
git update-index -z --add --index-info < "$INDEX_INFO" || { status error "staging failed"; exit 1; }
if [[ -f "$MANIFEST" ]]; then
  declare -A NOW=(); for f in "${PUBLISH[@]}"; do NOW["$f"]=1; done
  while IFS= read -r old; do
    [[ -n "$old" && -z "${NOW[$old]:-}" ]] && git rm -q --cached --ignore-unmatch -- "$old"
  done < "$MANIFEST"
fi
for b in "${BLOCKED[@]}"; do git rm -q --cached --ignore-unmatch -- "${b%%: *}"; done

blocked_json=$(printf '%s\n' "${BLOCKED[@]}" | python3 -c 'import json,sys; print(json.dumps([l for l in sys.stdin.read().splitlines() if l]))')
if git diff --cached --quiet 2>/dev/null && git rev-parse -q --verify HEAD >/dev/null; then
  status synced "Up to date." "{\"repo\":\"$REPO\",\"branch\":\"$BR\",\"files\":${#PUBLISH[@]},\"blocked\":$blocked_json}"
  exit 0
fi
git commit -q -m "swarm outputs $(date -u +%Y-%m-%dT%H:%MZ)" || { status error "commit failed"; exit 1; }
if out=$(git push -q origin "HEAD:refs/heads/$BR" 2>&1); then
  printf '%s\n' "${PUBLISH[@]}" > "$MANIFEST"
  status synced "Pushed $(git rev-parse --short HEAD)." "{\"repo\":\"$REPO\",\"branch\":\"$BR\",\"files\":${#PUBLISH[@]},\"commit\":\"$(git rev-parse HEAD)\",\"blocked\":$blocked_json}"
else
  if grep -qiE "permission denied|read only|write access" <<<"$out"; then
    status awaiting_deploy_key "Push refused: the deploy key needs write access on ${REPO}." "{\"repo\":\"$REPO\"}"
  else
    status error "push failed: ${out:0:200}" "{\"repo\":\"$REPO\"}"
  fi
fi
