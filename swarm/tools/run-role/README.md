# run-role: start one role with an agent CLI

```bash
swarm/tools/run-role/run-role.sh <slug> "<task>" [--cli claude|codex|gemini|opencode] [--dry-run]
swarm/tools/run-role/run-role.sh --install-codex-rules     # once per checkout, and after editing permissions.json
```

Starts the role headless, in its folder `$ONE_TEAM/roles/<slug>/`, with the shared rules (`$ONE_TEAM/CLAUDE.md`) and
its charter as instructions, its notes named in the prompt, `ONE_REPO` / `ONE_TEAM` / `ONE_WORK` set, and the role's
command allow-list applied in the CLI's own permission format. Output goes to `$ONE_WORK/runs/<slug>/<UTC>.log`.
`--dry-run` prints the folder, environment and exact command and starts nothing. Exit code = the CLI's; 2 = bad
arguments; 3 = Codex rules missing or stale.

As the wake gate's dispatch command:

```bash
WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude'
```

## Environment (all optional)

| Variable | Default | Meaning |
|---|---|---|
| `ONE_REPO` | the git checkout this script is in | the fork checkout |
| `ONE_TEAM` | `$ONE_REPO/swarm` | static team files |
| `ONE_WORK` | `$ONE_REPO/.one-team` | run-time state (git-ignored) |
| `ONE_SITE_REPO` | unset | site/content repo, made writable for the run when set |
| `RUN_ROLE_CLI` | `claude` | CLI when `--cli` is not given |
| `RUN_ROLE_MODEL` | the CLI's default | model name passed to the CLI |
| `RUN_ROLE_ARGS` | empty | extra CLI arguments (split on spaces), placed before the prompt |
| `RUN_ROLE_BIN` | the CLI's name on `PATH` | path of the CLI binary |
| `RUN_ROLE_PERMISSIONS` | `permissions.json` here | another allow-list file (tests) |

## How each CLI gets its instructions

| CLI | How the shared rules and charter arrive |
|---|---|
| Claude Code | loads `CLAUDE.md` from the role folder and every folder above it |
| Codex CLI | loads `CLAUDE.md` as a fallback for `AGENTS.md` per folder (`project_doc_fallback_filenames`), size limit raised to 64 KiB |
| Gemini CLI | the two files are piped on stdin ahead of the prompt (it loads only `GEMINI.md`, which the team does not use) |
| OpenCode | the two files are listed as `instructions` in its config; its own `CLAUDE.md` fallback is off so they load once |

## Command allow-list

`permissions.json` is the one source for every CLI (`render_permissions.py` converts it at start-up). A pattern
matches a command equal to it or starting with it plus a space; deny wins over allow; anything unlisted is refused
(Codex: runs in its sandbox, no network, writes only in the checkout). Roles get named sets; `*` is the default.
The list stops mistakes, not a determined agent (an allowed `node` can run anything): run roles as a separate user
with no push credentials (`docs/agents/HARNESS_SETUP.md#safety`).

## Checks

- `swarm/tools/tests/run_tool_tests.sh`: argument errors, role folder, deny list, per-role sets, Codex rules
  install / stale refusal, dry runs for all four CLIs. Offline, no CLI started.
- `cli-check/check_cli.sh [claude] [codex] [gemini] [opencode]`: starts each real CLI through `run-role.sh` against a
  mock model on 127.0.0.1 (isolated HOME, dummy key, no spend) and reports which instruction files reached the
  model and which commands ran or were refused (`git push` in three forms must be refused). Last run: Claude Code
  2.1, Codex CLI 0.128.0, Gemini CLI 0.71.1, OpenCode 1.19.6, all checks passed. Run it after upgrading a CLI.
