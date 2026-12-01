# Team tools

Small, portable tools the One team uses while it maintains a fork. Each folder has its own README. Nothing here is
tied to one machine: paths, ports, hosts and limits come from environment variables or flags, with defaults that
work in a fresh checkout.

| Tool | Used by | What it does | Needs |
|---|---|---|---|
| [`devslot/`](devslot/README.md) | every role that tests | queue for a dev-server slot, run tests against it, stop it; a watchdog stops dev servers that break the memory limits | bash, flock; watchdog: Linux |
| [`capture/`](capture/README.md) | core, app roles, reviewer, content | screenshot every screen x state x width x theme from a route list; offline summary of gaps and defects | Playwright, a running One |
| [`content-pipeline/`](content-pipeline/README.md) | content, site, reviewer | claim log with saved sources, product facts sheet, page map, brief template and 11 gates for honest comparison pages | Node 20+, Python 3; Playwright only for fetching |
| [`run-role/`](run-role/README.md) | the maintainer, the wake gate | starts one role headless with any of four agent CLIs: instructions, paths, one command allow-list for every CLI, a log per run | bash, python3, an agent CLI |
| [`wake-gate/`](wake-gate/README.md) | coordinator (run on a timer) | starts a role when a handoff addressed to it is waiting; wakes the coordinator on a new review result | bash, python3, any agent CLI |

**Run mode.** Standalone is the supported mode in this release: you run roles with an agent CLI (Claude Code, Codex,
Gemini CLI, OpenCode) started in the role's folder inside `$ONE_REPO` by `run-role/`, by hand or woken by
`wake-gate/` on a timer, and dev servers go through
`devslot/`. Running the One team under the shipped harness is not supported in this release; see
`docs/agents/HARNESS_SETUP.md` for what is planned.

**Folders.** Static team files live in `$ONE_TEAM` (default `$ONE_REPO/swarm`). Everything written at run time lives
in `$ONE_WORK` (default `$ONE_REPO/.one-team`, git-ignored): handoffs in `$ONE_WORK/walls/`, `$ONE_WORK/reviews/`,
`$ONE_WORK/program/`, `$ONE_WORK/plans/<role>/`, and tool state (`$ONE_WORK/wake-gate/`). The handoff layout is
described in `$ONE_TEAM/walls/README.md`. Keep handoff folders for handoffs only: another tool's task files (JSON
with `source`/`target` keys) never go there, and the wake gate ignores them if they do.

**Who maintains what.** These tools are files in `$ONE_REPO`, changed by the maintainer like any other repo change
(branch + review), not written by roles at run time. A role that wants a tool changed sends a change request to the
coordinator. The role that proposes and reviews changes: `content-pipeline/` = `content`, `capture/` = `site`,
`wake-gate/`, `devslot/`, `run-role/` and `tests/` = `coordinator`. The ownership table is in `$ONE_TEAM/CLAUDE.md`.

Every tool follows the same rule: a must-hold rule is enforced by a script, not by text in a charter (SW-11), and
each script can be shown to fail on a bad input (F-CT-15). After changing a tool, run its tests:
`content-pipeline/fixtures/run_fixtures.mjs` (each of the 11 content gates passes a good page and fails a defect; G10 in `--offline` mode, since its fetch step needs the network)
and `tests/run_tool_tests.sh` (wake gate, dev slots, watchdog, run-role dry runs; synthetic data in a temp folder, about 40 s, Linux).
After upgrading an agent CLI or editing `run-role/`, also run `run-role/cli-check/check_cli.sh` (mock model, no spend).
