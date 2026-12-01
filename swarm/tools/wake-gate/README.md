# Wake gate

Starts a role when a handoff file addressed to it is waiting and the role is not already running. Also wakes the
coordinator when a reviewer leaves a new review result.

**Run mode.** This release supports standalone mode: you run roles with an agent CLI in `$ONE_REPO`, and the wake
gate is what starts them when a handoff arrives (`$ONE_WORK/walls/<from>-to-<to>/*.json`). Without the gate, a
handoff waits until someone happens to open that role. Running the One team under the shipped harness is not
supported in this release; `docs/agents/HARNESS_SETUP.md` says what is planned and what the harness still needs.

**Handoff folders hold handoffs only.** One handoffs use the fields `from` / `to`. Other tools' task files (for
example an agent dispatcher's, with `source` / `target`) belong in that tool's own folder, never in
`$ONE_WORK/walls/`. If one lands there anyway, the gate ignores any JSON that has a `source` or `target` key, so it
never starts a role twice for the same job.

Why a gate and not a rule: "answer every handoff addressed to you" written in a charter is forgotten between
sessions; a timer that checks the folder is not (SW-11 gates, not text). The gate also senses its own failure: if
dispatches keep failing (for example an expired CLI login) it stops and leaves one surprise file for you instead of
burning its daily cap (SW-10: every sensor has a liveness check).

## Folders

| Variable | Default | Holds |
|---|---|---|
| `ONE_REPO` | current directory | the fork checkout |
| `ONE_TEAM` | `$ONE_REPO/swarm` | static team files: `CLAUDE.md`, `roles/<slug>/` (the gate reads the role list here) |
| `ONE_WORK` | `$ONE_REPO/.one-team` (git-ignored) | run-time state: `walls/`, `reviews/`, `program/`, `plans/`, and the gate's own `wake-gate/` folder |

## What counts as waiting

A file `$ONE_WORK/walls/<from>-to-<role>/*.json` is waiting when it is **unanswered**, however long ago the role last
ran:

- it is a One handoff (no `source` / `target` key) of `type` `request`, `result` or anything else except `ack` /
  `info` (those two never wake anyone). Results wake their addressee like requests: a reply the team is waiting for is
  work. The `status` field is not read: it is the sender's, and nobody edits another role's file;
- it is at least `WAKE_SETTLE_MIN` minutes old (its writer has finished);
- no file the role wrote after it names it (by file name or `id`, in `payload.in_reply_to`, which may be a list).
  A role that has nothing more to send closes a file by writing an `ack` handoff to the sender that names it. Files the role
  wrote = its handoffs in `$ONE_WORK/walls/<role>-to-*/`, plus any `$ONE_WORK/reviews/*/RESULT.json` whose `from` is
  the role (that is how the reviewer answers).

For the coordinator (`WAKE_COORDINATOR`, default `coordinator`), also: a `$ONE_WORK/reviews/<UTC>_<slug>/RESULT.json`
whose folder name (for example `2026-05-04T11-00-00Z_crm-pronouns`) the coordinator has not yet named in
`in_reply_to` of a handoff written after it. Naming `RESULT.json` alone does not count: name the folder.

**Re-waking.** If a run ends (or crashes, or fails to start) without answering, the files stay waiting. The gate
wakes the role for them again after `WAKE_RETRY_MIN` minutes (default 15), counted from the end of the last run,
doubling each time (15, 30, 60). After `WAKE_MAX_TRIES` wakes for the same file (default 4) it stops and writes one
notice, `$ONE_WORK/walls/wake-gate-to-maintainer/<UTC>_<role>_UNANSWERED.json`, listing the files. To retry, answer
the file (or `ack` it), or re-send the request as a new file. A role that crashes after starting work has not
answered, so it is woken again.

**Every path reaches the role.** The gate writes all waiting paths, one per line, to a list file
(`$WAKE_STATE/lists/<role>_<UTC>.txt`) and names it in the task; the dispatch also gets it as `WAKE_LIST`. The task
asks the role to read every file and then reply as its charter says (most roles: a result handoff to the sender;
the reviewer: its review files).

At most `WAKE_DAILY_CAP` wakes per role per UTC day. One gate runs at a time (`flock`). History is kept in the
ledger (below), so the gate itself needs no other state.

## Run

```bash
# see what it would do
ONE_REPO=~/one ./wake_gate.sh --dry-run

# for real: the command gets ROLE, TASK, WAKE_LIST, ONE_TEAM, ONE_REPO, ONE_WORK in its environment; working directory = the role folder
ONE_REPO=~/one WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude' ./wake_gate.sh
```

Use `run-role.sh` as the dispatch (`--cli claude|codex|gemini|opencode`): it gives the CLI the rules, write access to
the checkout and the role's command allow-list. A bare `claude -p "$TASK"` has none of those: the role cannot edit
the checkout, most commands are refused, and the gate still logs exit 0.

Config: `ONE_REPO`, `ONE_TEAM`, `ONE_WORK`, `WAKE_DISPATCH`, `WAKE_ROLES`, `WAKE_COORDINATOR`, `WAKE_STATE`
(default `$ONE_WORK/wake-gate`), `WAKE_DAILY_CAP` (24), `WAKE_SETTLE_MIN` (2), `WAKE_RETRY_MIN` (15),
`WAKE_MAX_TRIES` (4), `WAKE_FAIL_STOP` (2). All defaults are starting values; fit them from `wake.log`.

State it keeps (`$WAKE_STATE`): `ledger.jsonl` (one line per wake with the files it was for, per exit with exit
code, per unanswered notice), `wake.log`, `heartbeat` (last pass time, or PAUSED), `pids/<role>.pid`, `lists/`
(the list files), `<role>.out` (the dispatch's output).
Check the heartbeat from a different process (a second timer, your monitoring): a gate that stopped running looks
exactly like a quiet team.

## Schedule it

cron (every 5 minutes; cron's default `PATH` usually lacks the folder your agent CLI is in, so set it):

```
# put the folder your agent CLI is in first (often .local/bin in your home; check with `command -v claude`)
PATH=/usr/local/bin:/usr/bin:/bin
*/5 * * * * cd /path/to/one && ONE_REPO=$PWD WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude' swarm/tools/wake-gate/wake_gate.sh
```

systemd user timer:

```ini
# ~/.config/systemd/user/one-wake-gate.service
[Service]
Type=oneshot
WorkingDirectory=%h/one
Environment=ONE_REPO=%h/one
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment="WAKE_DISPATCH=\"$ONE_TEAM/tools/run-role/run-role.sh\" \"$ROLE\" \"$TASK\" --cli claude"
ExecStart=%h/one/swarm/tools/wake-gate/wake_gate.sh

# ~/.config/systemd/user/one-wake-gate.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
```

`systemctl --user enable --now one-wake-gate.timer`. Woken roles run detached (`setsid`), so the oneshot unit ends
at once; add `KillMode=process` to the service if your systemd kills the whole group.

## Resume after a pause

Fix the cause, run one dispatch by hand, then append a success line so the gate resumes:
`echo '{"utc":"'$(date -u +%FT%TZ)'","role":"manual","event":"exit","rc":0}' >> $ONE_WORK/wake-gate/ledger.jsonl`.
