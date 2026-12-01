# Architecture

## Users and directories

| User | Runs | Can read | Cannot read |
|---|---|---|---|
| `swarm` | the dispatcher and every agent run (Claude Code or another harness) | its own folder `/home/swarm/team`, `/srv/box`, managed-infra credentials in `/etc/box/infra` | the API key, OAuth state, the GitHub deploy key |
| `boxmcp` | the client's MCP server | `/srv/box`, the published credit status | the swarm's folder, the API key, managed-infra credentials |
| `boxsync` | the GitHub push (every 5 minutes) | `/srv/box/outputs`, its own deploy key, managed-infra credentials (to block them) | the swarm's folder, the API key |
| `boxkey` | the model-key proxy | the model keys and the endpoint list | client data (not in the shared group) |

`/srv/box` is the only shared area:

```
/srv/box/inbox/        client requests in (written by the MCP server, consumed by the dispatcher)
/srv/box/requests/     status + reply per request (written by the dispatcher, client-safe fields only)
/srv/box/outputs/      the client's work product
/srv/box/uploads/      the client's files
/srv/box/credentials/  secrets the client stored for the swarm to use (never displayed)
/srv/box/state/        specialists list, heartbeat, delivery events, schedules, GitHub status
```

The swarm's own folder holds the rules, roles, internal handoffs, logs and plans:

```
/home/swarm/team/CLAUDE.md                  shared rules (loaded into every run)
/home/swarm/team/handbook/*.md              design and splitting-work handbooks
/home/swarm/team/roles/<slug>/              CLAUDE.md + role.json (+ NOTES.md, append-only memory)
/home/swarm/team/walls/<src>-to-<dst>/      one JSON file per task handed between roles
/home/swarm/team/logs/, state/, plans/      run logs, measurement logs, registered helper plans
```

## A request, end to end

1. The client calls `send_request` (or `send_to_specialist`). The MCP server writes the request to `requests/` and
   `inbox/`.
2. The dispatcher turns the inbox item into a task file for the target role and starts a run in that role's folder,
   with the shared rules and the role's own `CLAUDE.md` loaded. The run uses Claude Code unless
   `/etc/box/harnesses.json` names another harness for that role (`docs/HARNESSES.md`).
3. A role may `delegate` self-contained tasks to its child roles, or `spawn-subroot` a new child (at most 5 children
   per role, 3 levels below the coordinator). Delegated tasks start when the delegating turn ends; when all of them
   finish, the delegating role is resumed in the same conversation with every reply (on a harness without session
   resume, in a new session whose task text carries the original task and the earlier reply).
4. When the top task completes, the dispatcher writes the redacted reply and the list of outputs to `requests/`
   and appends a `delivered` event. The client reads it with `read_request`.

Runs are stopped only when they go silent for a long time, not for being long. Each task is retried a bounded number
of times; a run that fails because the credit is used up is parked, not failed.

## Boundary checks (client side)

| Check | Where | What it does |
|---|---|---|
| Reply redaction | dispatcher `scrub()`, MCP `leakRedact()` | removes internal paths (named locations, and any host path outside the client's outputs and uploads), secrets, the model endpoint, model ids, and stored credential values in plain, hex, URL-encoded and base64 forms |
| Instruction-copy guard | dispatcher quarantine, MCP `outputBlockReason()` / `clientReply()` | hashes of every 8-word window of the rules; an output or reply that reproduces 3+ windows is held back |
| Output quarantine | dispatcher | moves an offending output out of `outputs/` before any client channel sees it, and records an `output_withheld` event (path + reason, no content) |
| GitHub sync guard | `sync_outputs.sh` + `scan_outputs.py` | each file is opened without following links, read once, checked (binary and UTF-16/32 text included) and exactly those bytes are pushed; never pushes internal file names, `.env` files, secrets, or stored or managed credential values (plain and encoded) |
| Data export | MCP `request_data_export` | outputs, uploads and the client view of each request; every output and upload is checked over all its bytes and written from the checked open file; anything refused (including a credential copied into uploads) is left out |

## Agent harnesses

Each role runs on one of five harnesses: `claude` (Claude Code, the default), `codex`, `gemini`, `antigravity` or
`open` (OpenCode against any OpenAI-compatible endpoint, including open-weight models served on the box). The
choice comes only from root-owned configuration. Every harness reaches models only through the key proxy with a
placeholder key, is pinned by hash, runs with its own home folder that is reset before each run, and is read back
only through its structured final message. The two hooks below exist for Claude Code only; for the other harnesses
every run starts in a fresh, dispatcher-built working folder (planted instruction files stop the run), helper
agents are switched off, and client folders are named by path instead of being part of Gemini's or agy's
workspace. The rules files are root-owned for every harness. Details and limits: `docs/HARNESSES.md`.

## Inside the swarm

- **Standing files** (shared rules, handbooks, role files) do not change during a request. The `standing-gate` hook
  allows a file-tool write in the swarm's folder only to a role's `NOTES.md`, append-only; it also denies instruction
  and settings files (`CLAUDE.md`, `CLAUDE.local.md`, `.claude/`, `.mcp.json`) outside the client's outputs. The
  dispatcher hash-checks standing files before and after every run and logs any change made another way. The files
  themselves are root-owned and read-only to the swarm (`standing-seal`), and a detector reports any link, hard link,
  ownership change or edit every loop (`docs/HARNESSES.md`).
- **Helpers** (sub-agents inside one run) start only from a plan registered with `work-plan`; the `subagent-gate`
  hook denies anything else, caps how many run at once, and records every launch; the dispatcher compares that record
  with the run's own session log. See `payload/seedling/team/handbook/splitting-work.md`.
- **Measurement**: per-run activity counts (`logs/activity.jsonl`), helper fan-out records (`logs/fanout.jsonl`), and
  the size of the standing files as a share of the context window (`logs/standing_files.jsonl`).

## What runs where you choose

The model-key proxy in this repository holds the keys (one per provider) and restricts routes but does not meter
usage. Provisioning of
managed hosting and databases (`request-infra`) and collection of the daily fingerprint are interfaces: the box writes
requests and summaries; something you run fulfils or collects them. See `docs/INTERFACES.md`.
