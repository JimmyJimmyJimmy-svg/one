# seedling

A small, self-contained AI swarm that runs on one server for one client. The client talks to it through an MCP
connector (for example a claude.ai custom connector); behind that, a coordinating role plans each request, hands
parts to specialist roles, grows new specialists for long-lived work, and replies. Every file the swarm produces lands
in an outputs folder that belongs to the client, can be synced to the client's own GitHub repository, and can be
exported at any time.

The swarm's agents are Claude Code sessions by default; any role can instead run on OpenAI Codex CLI, Gemini CLI,
Google Antigravity CLI, or OpenCode with open-weight models on your own server (`docs/HARNESSES.md`). This
repository is everything around them: the coordination loop, the
rules and role templates the agents work from, the client-facing MCP server, the boundary checks between the swarm
and the client, and the install and self-check scripts.

## What is in this repository

| Path | What it is |
|---|---|
| `payload/seedling/team/` | Shared operating rules (`CLAUDE.md`), two handbooks (design, splitting work across helpers) and six role templates: coordinator, sales-marketing, site-builder, app-builder, visual-qa, analyst |
| `payload/dispatcher/` | The coordination loop (`box_dispatcher.py`), the harness adapters (`harnesses.py`) and the commands the agents use: `delegate`, `spawn-subroot`, `work-plan`, `request-infra`, plus two Claude Code hooks: `subagent-gate` (helper launches) and `standing-gate` (file writes) |
| `payload/box-mcp/` | The client's MCP server (Node): OAuth sign-in with an access code, request and reply tools, outputs, uploads, schedules, data export, GitHub sync settings |
| `payload/keyproxy/` | The model-key proxy: the only process that holds model keys (Anthropic, OpenAI, Google, OpenAI-compatible endpoints). This edition does no usage metering (see `docs/INTERFACES.md`) |
| `payload/visual-check/` | Renders pages at five widths and fails on broken layout and legibility |
| `payload/fingerprint/` | Daily counts-only activity summary, with its privacy contract in the file header |
| `payload/sync/` | Pushes outputs (and only outputs) to the client's GitHub repository |
| `payload/systemd/`, `payload/nginx/` | Service units and the web front template |
| `payload/install_box.sh`, `payload/attest_box.sh` | Installer for a fresh Debian 12 server, and the self-check it ends with |
| `tests/`, `demo/` | Local tests on synthetic data and a local demo; no root, no network, stand-ins for Claude Code and the other harnesses |
| `docs/` | Architecture, agent harnesses, interfaces to parts you run yourself, self-hosting steps, helper measurements |

## Try it locally (no server, no API key)

Requirements: Python 3.11+, Node 22, git, `tar`. Then:

```bash
(cd payload/box-mcp && npm ci)
python3 demo/local_demo.py          # one request through the whole stack, with a stand-in for Claude Code
scripts/run_tests.sh                # end-to-end, boundary-hardening and harness tests
```

The demo starts the key proxy against a fake model API, the MCP server and the coordination loop in a temporary
folder, signs in with a token, sends one request, and prints the reply and the files produced.

## Run it on a server

See `docs/SELF_HOSTING.md`. In short: a Debian 12 server with 2 GB+ RAM, a domain name pointing at it, an Anthropic
API key (or another provider's key, or your own model server); stage the inputs with `scripts/stage_install.sh`, run `payload/install_box.sh` as root, and connect your MCP
client with the access code the installer prints. `attest_box.sh` checks every boundary after install.

## Design in one page

- **Four users, one narrow boundary.** `swarm` runs the agents; `boxmcp` runs the client's MCP server; `boxsync`
  pushes outputs to GitHub; `boxkey` holds the model keys. They share only `/srv/box` (requests, replies, outputs,
  uploads, client-stored credentials). The swarm cannot read any model key, the OAuth state or the GitHub deploy key; the
  MCP server cannot read the swarm's rules or logs.
- **Every reply and output is checked at the boundary.** Replies are redacted (internal paths, secrets, stored
  credential values in plain and encoded forms); an output that quotes the swarm's instructions or holds a secret is
  held back and the client is told which file and why; the GitHub sync and the data export apply the same checks.
- **The rules files do not change during a request.** A role's lessons go into its append-only `NOTES.md`; a hook
  denies file-tool writes to anything else in the swarm's own folder, and the dispatcher hash-checks the rules before
  and after every run.
- **Helpers start only from a registered plan.** Splitting work across sub-agents is a measured trade-off, not a
  default (see `docs/HELPER_MEASUREMENTS.md`); a hook enforces the plan, a log check counts every launch.
- **Plain ownership.** Outputs belong to the client; the swarm prepares and the client ships, unless a request
  explicitly authorises a deploy or a send.

## Status

Pilot software. Interfaces may change. Report security problems privately:
see `SECURITY.md`.

## Licence

Apache-2.0, like the rest of this repository (`LICENSE` and `NOTICE` at the repository root). Third-party components: `THIRD_PARTY.md`.
