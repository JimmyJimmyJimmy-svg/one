# Self-hosting

One server runs one swarm for one client. These steps install it on a fresh server you control.

## You need

- A Debian 12 server with at least 2 GB RAM (about 1.5 GB more per concurrent agent run), a CPU with SSE4.2
  (some providers need "host CPU passthrough" turned on), and SSH access as root.
- A domain name with an A record pointing at the server (the installer gets a TLS certificate for it).
- An Anthropic API key for this box (only the key proxy will be able to read it), or keys for another provider, or
  an OpenAI-compatible model server: see `docs/HARNESSES.md` to run roles on Codex CLI, Gemini CLI, Antigravity CLI
  or OpenCode with open-weight models.
- The Node.js 22 Linux x64 tarball from nodejs.org (check its SHA-256 against the published `SHASUMS256.txt`).

## 1. Write `box.env`

```bash
BOX_ID=acme                       # lowercase slug
BOX_NAME="Acme Swarm"             # shown on the sign-in page
BOX_DOMAIN=swarm.acme.example     # A record -> this server
LE_EMAIL=admin@acme.example       # Let's Encrypt account e-mail
CLAUDE_VERSION=2.1.319            # Claude Code version to install (pinned; auto-update is off)
CLAUDE_SHA256=<64 hex>            # sha256 of that version's Linux binary (staged with --claude-binary; no curl | bash)
SUBROOTS=sales-marketing,site-builder,app-builder,visual-qa,analyst   # preloaded specialists (optional)
WITH_BROWSER=1                    # headless Chromium for screenshots and visual-check (optional)
# optional: BOX_MAX_CONCURRENT, BOX_MODEL_COORDINATOR, BOX_MODEL_SUBROOT, BOX_IDLE_TIMEOUT_S, BOX_MAX_DEPTH, BOX_MAX_CHILDREN
```

## 2. Stage and install (on the server, as root)

```bash
git clone <this repository> seedling && cd seedling
scripts/stage_install.sh --env box.env --admin-keys ~/.ssh/authorized_keys \
    --anthropic-key-file /root/anthropic_key.txt --node-tarball node-v22.23.4-linux-x64.tar.xz \
    --claude-binary claude-2.1.319-linux-x64       # from Anthropic's release for CLAUDE_VERSION; check its checksum
bash /root/box-install/payload/install_box.sh
```

To use other harnesses, add `--harnesses harnesses.json`, `--keyproxy-providers keyproxy_providers.json` and
`--provider-keys provider_keys.env` (the Anthropic key is then optional). Install the harness binaries yourself
first and pin them (`docs/HARNESSES.md`).

The installer is idempotent; re-running it updates code and role files and keeps notes, data and secrets. It:
hardens SSH to key-only, turns on the firewall (22/80/443), creates the four service users and the shared folders,
installs Node, Claude Code and (optionally) Chromium, writes the rules and role templates, installs the services,
gets a TLS certificate, creates the operator access code (`/root/box-install/ACCESS_CODE`) and runs
`attest_box.sh`. Every attest line must read PASS (or SKIP for an optional check).

`admin_keys.pub` replaces root's `authorized_keys`: include every key you need to keep access.

## 3. Connect

In claude.ai (Settings > Connectors > Add custom connector) or any MCP client, use `https://<BOX_DOMAIN>/mcp`. The
sign-in page asks for the access code. To rotate it: `cd /opt/box/box-mcp && sudo -u boxmcp env
BOX_MCP_STATE=/var/lib/box-mcp node src/admin.js new-access-code` (this signs every client out).

OAuth clients may register only redirect addresses on an allow-list (`BOX_OAUTH_REDIRECT_HOSTS` in
`/etc/box/mcp.env`, default `claude.ai,claude.com,localhost,127.0.0.1`). Add the host of any other MCP client you use.

## 4. Operate

- `bash /opt/box/attest_box.sh` any time: services, user isolation, key custody, hooks, liveness, public endpoint.
- Logs: `journalctl -u box-dispatcher -u box-mcp -u box-keyproxy`.
- Helper settings: `/etc/box/harness.json` (see `docs/INTERFACES.md`).
- Rules files, the swarm's home, `~/.claude` and the Claude Code binary (`/opt/box-claude/<version>/claude`) are
  root-owned and read-only to the swarm. Edit rules as root with `standing-seal edit <path>` (for example
  `standing-seal edit CLAUDE.md` or `standing-seal edit roles/coordinator/CLAUDE.md`); `standing-seal check --home
  /home/swarm` lists anything not sealed (`attest_box.sh` runs it). Anything moved aside is kept in
  `/var/lib/box-seal/aside/`. New roles grown by the swarm are sealed at once (`box-standing-seal.path`).
  Re-running the installer on a box installed before this change converts it (home, team folder and rules become
  root-owned); test that on a non-client box first.
- Agent harness per role and the failover override: `/etc/box/harnesses.json`, `BOX_HARNESS_OVERRIDE` in
  `/etc/box/swarm.env` (`docs/HARNESSES.md`). Restart `box-dispatcher` after editing `swarm.env`; `harnesses.json` is
  read at every run start. Errors: `logs/harness_errors.jsonl` in the swarm's folder.
- What this edition does not include: usage metering and billing, provisioning of managed hosting and databases,
  collection of fingerprints. Each is an interface (`docs/INTERFACES.md`).

## Security notes

Read `SECURITY.md` before giving the swarm credentials. In short: the swarm can read anything you store for it and
anything provisioned for it, so give it the narrowest credential that does the job (one project, one repository).
