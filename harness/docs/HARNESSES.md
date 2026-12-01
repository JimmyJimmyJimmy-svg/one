# Agent harnesses

A *harness* is the command-line agent that does the work of a role: it reads the role's rules, calls a model, and
uses tools (files, shell) in the role's folder. The dispatcher starts one harness process per task run. Five are
supported:

| Name | Tool | Licence | Talks to | Output the dispatcher reads |
|---|---|---|---|---|
| `claude` (default) | Claude Code | proprietary (Anthropic), installed by `install_box.sh` | Anthropic, via the key proxy | `stream-json` events, final `result` event |
| `codex` | OpenAI Codex CLI | Apache-2.0 | OpenAI Responses API, via the key proxy | `exec --json` events + `--output-last-message` file |
| `gemini` | Gemini CLI | Apache-2.0 | Google Gemini API, via the key proxy | `stream-json` events, final `result` event |
| `antigravity` | Google Antigravity CLI (`agy`) | proprietary (Google); never bundled | Google Gemini API, via the key proxy | `stream-json` events with its own field names (`event`, `step_update`, `result`) |
| `open` | OpenCode | MIT | any OpenAI-compatible endpoint, via the key proxy | `run --format json` events |

With `open` and a model server on the box itself (llama.cpp, vLLM, SGLang or Ollama serving open-weight models), no
outside vendor is involved in any run. With nothing configured, every role runs on `claude` exactly as before: the
command line is byte-for-byte the one earlier versions built, and only the default path has been measured in
production (see `HELPER_MEASUREMENTS.md`).

## Choosing a harness per role

`/etc/box/harnesses.json` (owned by root, mode 0640, group `swarm`; the dispatcher refuses a copy it could edit, or one
that is group- or world-writable). Not to be confused with `/etc/box/harness.json`, the helper settings: the
dispatcher logs a warning, and `attest_box.sh` fails, if selection keys are put there by mistake.

```json
{
  "default": "claude",
  "roles": {"site-builder": "open", "analyst": "codex"},
  "reference_roles": ["coordinator"],
  "reference_ack": false,
  "harnesses": {
    "codex":       {"bin": "/opt/box-harness/codex/codex", "sha256": "<64 hex>", "model": "", "sandbox": "danger-full-access"},
    "gemini":      {"bin": "/opt/box-harness/gemini/node_modules/@google/gemini-cli/bundle/gemini.js",
                    "tree": "/opt/box-harness/gemini/node_modules/@google/gemini-cli", "tree_sha256": "<64 hex>",
                    "interpreter": "/usr/local/bin/node", "interpreter_sha256": "<64 hex>", "model": ""},
    "antigravity": {"bin": "/opt/box-harness/agy/1.5.18/antigravity", "sha256": "<64 hex>", "model": ""},
    "open":        {"bin": "/opt/box-harness/opencode/opencode", "sha256": "<64 hex>", "endpoint": "local",
                    "model": "qwen3.5-4b", "context": 32768, "output": 8192, "role_models": {"analyst": "other-model-id"}}
  }
}
```

- **Order of precedence**: the override (below) > `roles[<role>]` > `default` > `claude`.
- **Override**: `BOX_HARNESS_OVERRIDE=<name>` in `box.env` (written to `/etc/box/swarm.env` by the installer), or `"override"` in the file, moves every role
  to one harness at once, for example to keep working when one provider is unavailable. Remove it to go back.
- **Reference roles**: roles listed in `reference_roles` (default: the coordinator, which holds the client
  conversation) stay on `claude` unless you acknowledge the change with `"reference_ack": true` or
  `BOX_HARNESS_OVERRIDE_ACK=admin` in `swarm.env`. Without the acknowledgement the dispatcher logs the reason and runs
  `claude`. A box with no Anthropic key at all therefore needs the acknowledgement.
- **Model**: `model` per harness, `role_models` per role. Empty = the harness's own default (`open` needs a model id).
- **Pinning** (required): `sha256` of the binary, or `tree_sha256` of its install folder (`tree`, default: the
  binary's folder). A binary that is a script (`#!`, such as Gemini CLI's `gemini.js`) must also name its
  `interpreter` by absolute path with `interpreter_sha256`; it is started as `<interpreter> <script>`, never through
  `PATH` (where the swarm's own `~/.local/bin` comes first). The dispatcher hashes before every launch and does not
  start a harness that does not match. The binary, the interpreter, the pinned folder and every folder above them up
  to `/` must not be writable by the dispatcher user (otherwise a file could be swapped between the check and the
  start). Links inside a pinned folder are part of the hash; a link that leaves the folder is refused. To run
  unpinned you must say so: `"unpinned_ok": true`. Compute the values with
  `python3 /opt/box/dispatcher/harnesses.py sha256 <file>` or `... tree-sha256 <folder>`.
- A harness that cannot run safely (not pinned, hash mismatch, a credential file in its home, planted instruction
  files, a missing section) fails the task at once with a plain reply to the client ("the agent tool ... is not set
  up correctly") and a line in `logs/harness_errors.jsonl`. It is not retried: the same problem would recur.
- **A broken `harnesses.json`** (unreadable, wrong owner or mode, not JSON, or a value of the wrong type) never stops
  the reference roles: they run on `claude` exactly as without the file, and the reason is logged. Every other role
  fails closed until the file is fixed (it may have been meant for a harness with no outside vendor). Harness names
  are not case-sensitive.

## Model keys: the proxy handles every provider

No harness ever holds a model key. Each one is pointed at the key proxy on `127.0.0.1:3200` with the same non-secret
placeholder Claude Code uses; the proxy (user `boxkey`) removes whatever credential arrives and adds the real one.

| Route on the proxy | Upstream | Key (in `/etc/box/keyproxy.env` or `keyproxy-provider-keys.env`) | Header sent upstream | Allowed calls |
|---|---|---|---|---|
| `/v1/...` | Anthropic | `ANTHROPIC_API_KEY` | `x-api-key` | messages, count_tokens, model list (unchanged) |
| `/openai/v1/...` | OpenAI | `OPENAI_API_KEY` | `Authorization: Bearer` | responses, chat/completions, model list |
| `/gemini/v1beta/...` | Google Gemini API | `GEMINI_API_KEY` | `x-goog-api-key` (a `key=` query parameter is removed) | generateContent, streamGenerateContent, countTokens, model list |
| `/open/<endpoint>/v1/...` | the endpoint's `base_url` | the endpoint's `key_env`, or none | `Authorization: Bearer`, or nothing | chat/completions, model list |

A provider with no key configured, an endpoint not in the file, and any other route answer 403. OpenAI-compatible
endpoints are defined in `/etc/box/keyproxy-providers.json` (root:boxkey 0640; the swarm cannot read it, so it never
learns where model traffic goes):

```json
{
  "open": {
    "local":  {"base_url": "http://127.0.0.1:8471/v1", "key_env": null, "listener_user": "boxllm", "models": ["qwen3.5-4b"]},
    "gpu":    {"base_url": "https://inference.example.net/v1", "key_env": "GPU_ENDPOINT_KEY"}
  },
  "openai": {"models": ["gpt-5.5"]}
}
```

- **Local endpoints** (any `127.x.x.x`, `::1`, `0.0.0.0`, and any name that resolves to one of them) must name
  `listener_user`, the user that runs the model server. Before every request the proxy checks in `/proc/net/tcp` that
  the process listening on that port (the scheme's default port if none is given) belongs to that user; otherwise it
  answers 502. Without this, any local user (including the swarm) could start a server on
  the port while the real one is down and receive every role's prompts, and a key if one were configured.
- **Remote endpoints** must use https. `"allow_plain_http": true` permits plain http on a trusted LAN, for keyless
  endpoints only (a key would otherwise cross the network in clear).
- `models` (optional, per endpoint and for `openai`) limits which model ids the key may be used for.
- Keys: put `NAME=value` lines in `provider_keys.env` when staging (`scripts/stage_install.sh --provider-keys`); the
  installer accepts only `OPENAI_API_KEY`, `GEMINI_API_KEY` and the `key_env` names in the providers file, keeps them
  in `/etc/box/keyproxy-provider-keys.env` (root:boxkey 0640) and shreds the staged copy.
- Usage metering: the proxy in this repository does not meter any provider. A metering proxy must keep the same
  routes and the credit-status contract in `INTERFACES.md`.

## What the dispatcher does for every non-default harness

| | codex | gemini | antigravity | open |
|---|---|---|---|---|
| Command | `codex exec --json --ephemeral --ignore-user-config --ignore-rules -s <sandbox> -C <run folder> -c model_provider=box -c features.multi_agent=false -c project_root_markers=[".git"] ... -o <file> <task>` | `gemini --skip-trust --approval-mode yolo -o stream-json -p <task>` (no `--include-directories`) | `agy --settings {"modelProvider":"gemini"} --dangerously-skip-permissions --output-format stream-json -p <task>` (no `--add-dir`) | `opencode run --format json --auto --pure --title box-run -m box/<model> <task>` |
| Rules file it loads | `AGENTS.md` (cap set to 32,768 bytes) | `GEMINI.md` | `AGENTS.md` (its loader cuts at 24,000 bytes) | `.box-rules.md`, passed as an explicit instructions file |
| Provider setting | custom provider `box` = proxy `/openai/v1`, key variable `BOX_PROXY_KEY` | `GOOGLE_GEMINI_BASE_URL` = proxy `/gemini` | same as gemini | inline config: provider `box` = proxy `/open/<endpoint>/v1` |
| Side calls switched off | analytics (`analytics.enabled=false`); user config and rules files ignored; no session files; its installation id is deleted before every run, so it is not a stable box identifier | usage statistics, telemetry and auto-update off in a root-owned system settings file (`harness_files/gemini-settings.json`; Gemini CLI ignores that file unless it and every folder above it are owned by root and not group/world-writable, which `attest_box.sh` checks) | auto-update (`AGY_CLI_DISABLE_AUTO_UPDATE=1`) | auto-update, model catalogue fetch, LSP downloads, sharing, default and external plugins, project config, Claude Code compatibility files |
| Helper agents and skills | off: `features.multi_agent=false` removes `spawn_agent`, `send_input`, `resume_agent`, `wait_agent`, `close_agent` (verified on 0.128.0); no skills in the run folder or home | off: sub-agents disabled, skills disabled, `invoke_agent` and `activate_skill` excluded (verified on 0.71.1) | not switched off (see limits) | `task` tool denied; no skills loaded (verified on 1.19.6) |

For each run the dispatcher also:

- **builds a fresh working folder for the run** (`state/harness/<name>/runs/<run>/`, deleted when the run ends): the
  rules file the tool loads, written from the shared `CLAUDE.md` and the role's `CLAUDE.md`; a full copy in
  `.box-rules.md`; a `.git` marker, so Codex and Gemini treat this folder as the project root and look no further up
  (Gemini is also told not to look upward at all); a link to the role's `NOTES.md`; and a private temp folder
  (`TMPDIR`; Gemini writes the whole prompt into an error report there). The tool never runs in the role folder.
  If the rules are longer than the tool loads, the loaded file starts with an instruction to read the full copy, and
  the task says so too.
- **refuses planted instruction files**: an `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md`, `CLAUDE.local.md`,
  `opencode.json`, `.agents/`, `.gemini/`, `.codex/` or `.opencode/` in the team folder, in any role folder (at any
  depth), or an instruction file in any folder above the team folder, stops the run, with the list in the
  dispatcher log. The dispatcher never writes these there, so any such file was written by a run or copied in. A run
  on Claude Code logs them as well (Claude Code itself reads `CLAUDE.local.md`).
- **gives the harness its own home** (`state/harness/<name>/` in the swarm's folder, as `HOME` and the `XDG_*`
  folders) and, before each run, deletes the files there that could redirect its provider or add instructions,
  plugins or extensions (for example a global `opencode.json`; OpenCode merges a global config's `instructions` into
  every run even when an inline config is given). A credential file there (`.codex/auth.json`,
  `.gemini/oauth_creds.json`, OpenCode's `auth.json`) stops the run: it would mean the harness can reach a provider
  without the proxy.
- **passes an allow-listed environment only**: `PATH`, locale and time zone, `TERM`, `USER`, `SHELL`, proxy
  settings, and the variables the run's own commands read (`BOX_ROLE`, `BOX_REQUEST_ID`, `BOX_WALL_ID`, `BOX_ROUND`,
  `BOX_ORG`, `BOX_SHARE`, `BOX_OUTPUTS`, `BOX_MAX_DEPTH`, `BOX_MAX_CHILDREN`, `BOX_MAX_ROUNDS`, `BOX_INFRA_DIR`,
  `BOX_HARNESS_CONFIG`). Everything else is dropped (`PGPASSWORD`, `*_AUTH`, `*_COOKIE`, provider keys, ...). An
  allowed name is still dropped if its value looks like a key, a token, a JWT, a private key (`-----BEGIN`) or a URL
  with a password. `BOX_HARNESS_ENV_PASS=NAME,NAME` in `swarm.env` passes more names.
- **keeps client folders out of Gemini's and agy's workspace**: Gemini CLI 0.71.1 loads `GEMINI.md` from every folder
  it is given (`--include-directories`), even with `loadMemoryFromIncludeDirectories` off, so a client upload named
  `GEMINI.md` would become instructions. These two harnesses get no client folders: the task names the outputs,
  uploads and credentials paths and tells the tool to use its shell for them. An instruction file or skill folder in
  the client folders also stops a Gemini or agy run (`GEMINI.md`, `AGENTS.md`, `.agents/` and the like, any depth),
  and the output quarantine, the client read guard and the GitHub sync withhold such files (`GEMINI.md`,
  `AGENTS.md`, `AGENTS.override.md`, `.box-rules.md`, anything under `.agents/skills`, `.gemini/skills`,
  `.codex/skills`, `.opencode/skills`).
- **passes long tasks in a file**: a task over 96 KB is written to `logs/prompts/<run>.md` and the harness is told to
  read it (one command-line argument is limited to 128 KiB on Linux).
- **carries the history in the task**: these harnesses start a new session every round, so when a role is resumed
  after delegating, or a request continues an earlier one, the original task and the earlier reply are included in
  the new task text. (Claude Code keeps resuming its own session as before.)

## Output, completion and the reply

- Only a structured final message counts as the reply: codex's last-message file (or last `agent_message`), the
  text gemini streams after its last tool call, agy's `result.response`, OpenCode's text in the step that ends with
  `stop`. Lines that are not JSON (banners, warnings, an echo of the task) are ignored, so raw output never reaches the
  client.
- A run succeeded only if the harness reported success (`turn.completed`; `result.status` `success`; agy status not
  `ERROR`; OpenCode `stop`) **and** produced a final message. Anything else is a failed run and is retried like any
  other.
- Replies from these harnesses are cut at 200,000 bytes (`BOX_HARNESS_REPLY_MAX_BYTES`), then go through the same
  redaction as every reply, plus rules for these harnesses only: model ids of the other families (GPT, o-series,
  Gemini, Gemma, Qwen, Llama, Mistral, DeepSeek, Phi, Kimi, GLM; so a reply from such a harness that names a model
  family shows `[model]`), every model id named in `harnesses.json`, the proxy address on any loopback name and port
  with its provider routes (`/openai`, `/gemini`, `/open/<endpoint>`), and the generated rules files. A Claude Code
  reply is redacted exactly as before; the only addition for every reply (and in the output quarantine, the client
  read guard and the GitHub sync guard) is the key formats of OpenAI, Google, Groq, Hugging Face and OpenRouter.
- Files written, shell command categories and token counts are read from each harness's own events into the same
  activity and usage logs, with a `harness` field.

## What only the default harness has

- **The two hooks.** `subagent-gate` (helper launches only from a registered plan) and `standing-gate` (no edits to
  standing files) are Claude Code hooks. The other harnesses have no equivalent hook surface the dispatcher can rely
  on. Instead:
  - helper agents are switched off (table above; not possible for agy);
  - **root-owned standing files** (for every harness, Claude Code included). `standing-seal` (root) makes:
    - the shared rules, the handbooks and every role's `CLAUDE.md` and `role.json` (the coordinator's included)
      `root:swarm 0640`, and role folders `0750`;
    - the team folder, `roles/` and the swarm's home `1770` (sticky: the swarm can create a folder, but cannot
      rename or replace anything root owns);
    - the swarm's home itself holds only an allow-list: the team folder, `~/.claude/` (`root:swarm 0750`, holding only
      `settings.json`, root `0644`), `~/.claude.json` (root `0644`), and root-owned copies of minimal `.bashrc`,
      `.profile` and `.gitconfig` from `harness_files/home/`. Anything else (`.local/`, `.config/`, caches, a
      swarm-written `.bashrc`) is moved aside. So there is no user `CLAUDE.md`, and no agents, commands, skills,
      hooks, plugins or shell rc files the swarm could write;
    - empty root-owned placeholders for every instruction name (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
      `AGENTS.override.md`, `GEMINI.md`, `.mcp.json`, `.agents/`, `.gemini/`, `.codex/`, `.opencode/`, `.claude/`)
      in the home, the team folder and `roles/`, so the swarm cannot create one where a tool reads it.

    A role folder may hold only `CLAUDE.md`, `role.json` and `NOTES.md` (which stays writable by the swarm);
    anything else is moved aside.

    The seal never follows a link. Every operation goes through file descriptors opened with `O_NOFOLLOW`, relative
    to the folder already opened, and a new role folder is made root-owned through its own descriptor before
    anything inside it is touched. What does not belong goes to a new folder with an unpredictable name in
    `/var/lib/box-seal/aside` (root `0700`, outside every folder the swarm can write), or is deleted if it cannot be
    moved there. A rules file that had to be moved is restored from the role template when the installer runs.

    When it runs:
    - the installer writes the rules through it (`standing-seal populate`, from a root-only staging folder);
    - `box-standing-seal.path` runs it whenever the home, the team folder or `roles/` changes (a role grown with
      `spawn-subroot` is sealed at once), and a timer runs it every minute.

    A file the swarm made (a new role's rules, or files on a box being converted) is never adopted: its content is
    copied into a fresh root-owned file that replaces it. A descriptor the swarm held open on the old file therefore
    no longer reaches the rules.

    One error does not stop the pass: it is reported and the next entry is sealed. The service is rate-limited
    (`StartLimitBurst`, `TriggerLimitBurst`), and the timer still runs every minute.

    Administrators edit with `standing-seal edit <path>` (every folder on the way must be a real, sealed folder), for
    example `standing-seal edit roles/coordinator/CLAUDE.md`. Each edit and each installed file is recorded in the
    root-owned journal `/var/lib/box-seal/journal/edits.jsonl` (path + sha256). `standing-seal check` reports
    anything not sealed.
  - **Claude Code itself** runs from a root-owned copy (`BOX_CLAUDE_BIN=/opt/box-claude/<version>/claude`), installed
    by root, never copied from the swarm's home. Its auto memory is off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
    `autoMemoryEnabled: false` in the managed settings). Claude Code 2.1.319 was checked offline with this layout:
    read-only home, `~/.claude`, `~/.claude.json` and working folder, only `projects/` writable. Runs succeed, both
    rules files load, and `--resume` continues the session (`oss/results`: `fix3_claude_probe_out.txt`).
  - **a detector**, not a guard: the dispatcher checks every loop, whether or not a run is active, that no rules file
    or role folder is a link, a hard-linked file, not owned by root, or changed, and records anything it finds in
    `logs/standing_violations.jsonl` (with the runs active at the time). It keeps nothing on disk. A change counts as
    an administrator's edit only if the journal (root-owned, not writable by others) records exactly that content;
    any other change is reported as `tampered`.
  - **a fresh home for every run.** Nothing a run writes into its home is seen by a later run.
    - Each run of Codex, Gemini, agy or OpenCode gets `HOME` and the `XDG_*` folders inside its own run folder, with
      the template dotfiles, deleted with it.
    - Claude Code (`BOX_RUN_HOME=1`, set by the installer) gets `HOME` and `CLAUDE_CONFIG_DIR` in a new folder
      (`state/runs/<run>/home`). It contains a copy of the root-owned `settings.json` and the template dotfiles, and is
      removed when the run ends. Its `session-env/` and `shell-snapshots/` scripts, settings and memory never carry
      over.
    - Session ids are chosen by the dispatcher: a new session gets `--session-id <uuid>`, bound to the task (wall)
      and role that own it. The id a run's log reports is never used. A role can resume only the session issued to
      that same wall and role, and only UUIDs are accepted.
    - Session transcripts are kept by the dispatcher (`state/claude-sessions/`), with their sha256 held in the
      dispatcher's memory. Only the transcript of the session issued for a run is stored, taken from that run's own
      home. A resume (after delegating, or on a continued request) copies only an unchanged
      transcript into the new run's folder. A transcript that changed since the dispatcher stored it is not resumed:
      the run starts a new session with the task's history in its task text, as on the other harnesses, and the
      change is reported (`session_tampered`). The same happens after a dispatcher restart, because no hash is held
      then.
    - With `BOX_RUN_HOME` unset, Claude Code runs exactly as before.
    - Checked offline on Claude Code 2.1.319: a run with a fresh `HOME` / `CLAUDE_CONFIG_DIR` succeeds and ignores
      the real home's `CLAUDE.md`. A resume in a second fresh folder that holds only the copied transcript continues
      the session. Without the transcript, Claude Code refuses to resume
      (`oss/results`: `fix4_claude_runhome_probe_out.txt`).
  - **no process outlives its run.** With `BOX_RUN_HOME=1` the dispatcher is a child subreaper
    (`PR_SET_CHILD_SUBREAPER`). Anything that escapes a run's process group and session (`setsid`, a double fork)
    is re-parented to the dispatcher, and every loop the dispatcher kills it together with everything below it. Run
    folders and run homes get unpredictable names. On a box with systemd, a stronger variant (not used here, because
    it needs a delegated cgroup) is one transient scope per run (`systemd-run --scope` with `KillMode=control-group`,
    or `Delegate=yes` on the dispatcher unit with one sub-cgroup per run), killed at the run's end.
  - **git cannot run code an earlier run planted.** Every run's environment sets `GIT_CEILING_DIRECTORIES` (git
    never looks above the run's working folder) and `GIT_CONFIG_COUNT` overrides (`core.fsmonitor=false`,
    `core.hooksPath=/dev/null`; repository hooks never run in a run, including client repositories in outputs). The
    team folder's top level is an allow-list (`CLAUDE.md`, `handbook`, `roles`, `walls`, `logs`, `state`, `plans`,
    `infra`, `fingerprints`, `quarantine` and the placeholders); anything else, such as a planted `.git` repository,
    is moved aside. An empty root-owned `.git` file sits in the home, the team folder and `roles/`.
  - **no folder the swarm can write is on the service `PATH`**, and Claude Code runs from a root-owned binary
    installed from a pinned, checksummed artefact (`CLAUDE_SHA256`, `stage_install.sh --claude-binary`), never
    `curl | bash`.
  - leftover processes: when a run on one of these harnesses ends, every process left in its process group or
    session is killed.
  Helper measurements and the splitting handbook apply to `claude` only.
- **Session resume** (see "carries the history" above).
- **Production measurements.** The other harnesses are tested here with stand-in binaries (`tests/harness_test.py`),
  not with real models; see the limits below.

## Installing and pinning the harnesses (not bundled)

Install each tool yourself into a root-owned folder (for example `/opt/box-harness/<name>/`), outside the swarm's
home, then pin it. Versions below are the ones this release was prepared against; hashes are what that install
produced, so check them against the checksums each tool's maker publishes, where they do.

| Harness | Install (as root) | Pin |
|---|---|---|
| codex | `npm install --prefix /opt/box-harness/codex-pkg @openai/codex@0.128.0`; point `bin` at the platform binary inside it (`node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex/codex`) | `sha256` (0.128.0 linux-x64: `ee37d1c34afdc84d4ede02e7593d968fb70e35f82780920a2fef861bf7c9f1d6`) |
| gemini | `npm install --prefix /opt/box-harness/gemini @google/gemini-cli@0.71.1`; `bin` = `node_modules/@google/gemini-cli/bundle/gemini.js`, `interpreter` = the root-owned node from the installer (`/usr/local/bin/node`) | `tree_sha256` of `node_modules/@google/gemini-cli` (a JavaScript bundle: pin the folder, not the entry file) and `interpreter_sha256` of node |
| antigravity | download the Linux build from Google's published release, check the checksum Google publishes with it, unpack into a version folder. Do not run its installer's shell-profile edits. Google's terms apply; this repository does not redistribute it. | `sha256` (1.5.18 linux-x64: `7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f`) |
| open | `npm install --prefix /opt/box-harness/opencode-pkg opencode-ai@1.19.6`; `bin` = `node_modules/opencode-linux-x64/bin/opencode` | `sha256` (1.19.6 linux-x64: `aab0a58cd7fc5a1f17495b76c08e79989d331653d8b63156aca2f6e9e36d1173`) |

Upgrading = install the new version, update the pin. A tool that updates itself is caught by the pin and stops
running until you re-pin.

### A box with no outside vendor

1. Run a model server as its own user, for example llama.cpp (`llama-server`, MIT) as user `boxllm` on
   `127.0.0.1:8471` with an open-weight model (each model has its own licence; read it). A small model on CPU is
   enough to prove the path works, not to do client work at a useful speed.
2. `keyproxy_providers.json`: `{"open": {"local": {"base_url": "http://127.0.0.1:8471/v1", "listener_user": "boxllm"}}}`.
3. `harnesses.json`: `{"default": "open", "reference_ack": true, "harnesses": {"open": {"bin": ..., "sha256": ...,
   "endpoint": "local", "model": "<id the server reports>", "context": 32768}}}`.
4. Stage with `--keyproxy-providers` and `--harnesses` and no Anthropic key, install, run `attest_box.sh`.

Size `context` to the model server's real context window: the shared rules plus a role's rules are about 15 KB
(roughly 4,000 tokens) before the task itself.

## Limits (read before relying on a non-default harness)

- No non-default harness has been run against a real model. `tests/harness_realcli_test.py` runs the real Codex CLI,
  Gemini CLI and OpenCode (when installed; set `BOX_TEST_CODEX_BIN`, `BOX_TEST_GEMINI_BIN`, `BOX_TEST_OPENCODE_BIN`)
  offline against a recording stand-in provider with planted files, and checks what reaches the "model". The rest of
  the tests use stand-ins. Field names can change between versions: pin versions, and re-run that test after an
  upgrade. agy is not covered by it.
- agy: that it honours `GOOGLE_GEMINI_BASE_URL` is inferred from its binary, not observed. If it ignores the
  variable it calls Google directly with the placeholder and fails; the key is never exposed either way. Its
  browser tooling, helper sidecars and browser sub-agent make network calls of their own; whether it sends telemetry
  is not documented; which instruction files it loads besides the generated one is not verified (it runs in the
  fresh run folder like the others).
- Root-owned standing files are what the installer in this repository sets up; it has not been run on a server
  for this release (this needs a two-user box test). A spawned role is writable by the swarm until the path unit
  seals it (seconds). A process that starts its own session (`setsid`) escapes the leftover-process kill. `NOTES.md`
  stays writable by design (changes are logged as lessons).
- Runs execute as one Unix user, so a run can still reach another run's folders while both are running (for example
  a concurrent run's home). Nothing persists past a run, no process outlives it, and transcripts are checked before
  a resume, but isolation between concurrent runs needs a user per run (not done). A run can shape its own resumed
  history: that is the same session continuing, not a channel to another task.
- `core.hooksPath=/dev/null` also disables hooks of client repositories in outputs (for example a commit hook a
  client's project relies on) while a run is working on them.
- The value-shape check in the environment allow-list catches plain, `%`-encoded, base64, mid-string and
  proxy-userinfo forms. It does not catch reversed, hex, base32, double-encoded or padded keys. These values can only
  come from the root-configured environment (an administrator's mistake, not an attack path).
- codex may try a WebSocket transport for the Responses API; the proxy forwards plain HTTP only (an upgrade
  request is refused), so such a call fails rather than going around the proxy. Codex `workspace-write` makes
  outputs, `walls/`, `plans/`, infra requests and the role's own folder writable; `spawn-subroot` is not available in
  that mode.
- OpenCode may fetch its plugin package from the npm registry into its config folder on first start; pre-install it
  or allow the registry in your egress rules. Its `skill` tool is offered, with no skills to load.
- Every harness can still reach the network for the work itself (as Claude Code can): restrict outbound traffic at
  the firewall if your clients need that. See `SECURITY.md`.
