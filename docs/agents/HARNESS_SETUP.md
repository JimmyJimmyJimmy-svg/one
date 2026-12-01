# Running the roles: harness setup

A role is a charter file plus the shared rules. Something has to start an agent with those as its instructions.
This release supports one way to do that:

| Path | Status in this release |
|---|---|
| **B. Standalone**: you run each role with an agent CLI (Claude Code, Codex CLI, Gemini CLI, OpenCode) in your checkout, by hand or woken by the wake gate | **Supported.** Every rule in `swarm/` assumes it |
| **A. The included harness** (`harness/`) on a server | Runs its **own** default team today. Running the One team under it is **not supported** in this release (reasons below) |

Path B comes first because it is the one that works. Rule ids in brackets, such as [SW-11], are defined in
[`swarm/theory/FORMULAS.md`](../../swarm/theory/FORMULAS.md); terms in
[`swarm/theory/GLOSSARY.md`](../../swarm/theory/GLOSSARY.md).

## Path B: standalone

### What a role run needs

1. **Instructions**: the shared rules `swarm/CLAUDE.md`, then the role's charter `swarm/roles/<slug>/CLAUDE.md`,
   then its memory `swarm/roles/<slug>/NOTES.md`, in that order.
2. **The paths**: `ONE_REPO`, `ONE_TEAM`, `ONE_WORK` (and `ONE_SITE_REPO` for `content` and `site`) in the
   environment ([HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#paths)).
3. **Write access to the checkout**, because the role edits files in `$ONE_REPO` and writes handoffs in `$ONE_WORK`.
4. **A fresh session per run.** Do not resume or continue an earlier session: a role remembers through `NOTES.md` and
   handoff files, and a reviewer must never share a session with the author [SA-3].

The wake gate starts each CLI with the role folder (`swarm/roles/<slug>/`) as its working directory. Use the same
when you start a role by hand: CLIs that load instruction files by walking up from the working directory then
find both the charter and the shared rules, and nothing from other roles.

### How each CLI picks up the role file

| CLI | Instruction file it loads | What to do for a One role |
|---|---|---|
| Claude Code | `CLAUDE.md` in the working directory and every folder above it | Nothing extra: from `swarm/roles/<slug>/` it loads the charter and `swarm/CLAUDE.md`. Add `--add-dir "$ONE_REPO"` so it may edit the checkout (by default it works inside the working directory only) |
| Codex CLI | `AGENTS.md` in each folder from the project root (the folder with `.git`) down to the working directory | Tell it to read `CLAUDE.md` where there is no `AGENTS.md`, and raise its size limit (the shared rules plus a charter are about 30 to 34 KB; Codex's default limit is 32 KiB): `-c 'project_doc_fallback_filenames=["CLAUDE.md"]' -c project_doc_max_bytes=65536`. Add `--add-dir "$ONE_REPO"` |
| Gemini CLI | `GEMINI.md`, in the working directory, the folders above it, the folders below it, and every folder passed with `--include-directories` | Do not create `GEMINI.md` files and do not set its context file name to `CLAUDE.md`: with the checkout included it would load every role's charter at once. Name the files in the prompt instead (below). Add `--include-directories "$ONE_REPO"` |
| OpenCode | `AGENTS.md` walking up from the working directory; `CLAUDE.md` where there is no `AGENTS.md` (its Claude Code compatibility, which `OPENCODE_DISABLE_CLAUDE_CODE` turns off) | Nothing extra from the role folder; its project root is the git checkout, so it can edit `$ONE_REPO` |

Do not add `AGENTS.md` or `GEMINI.md` copies of the charters to the checkout. Two copies of a rule drift apart
[SW-7], and the fallback settings above make copies unnecessary.

**Always name the files in the prompt as well.** Automatic loading differs between CLIs and versions; a prompt
that says "read these first" works in all of them and costs a few lines. The examples below start every prompt
with:

```
Read $ONE_TEAM/CLAUDE.md, then $ONE_TEAM/roles/$ROLE/CLAUDE.md and NOTES.md, before anything else. The checkout is $ONE_REPO.
```

What was checked for this page: `swarm/tools/run-role/cli-check/check_cli.sh` starts each CLI through
`run-role.sh` against a local mock model (no account, no spend) and reads what the CLI sent. With Claude Code 2.1,
Codex CLI 0.128.0, Gemini CLI 0.71.1 and OpenCode 1.19.6, each sent the shared rules and the role's charter exactly
once and no other role's charter; each ran allowed commands (`git log`, `node`) and refused `git push` in three
forms (plain, `git -C . push`, and after `&&`). Run it again after you upgrade a CLI. The hand-written commands
further down were checked only against `--help`; prefer `run-role.sh`.

### Start a role by hand

The simplest way is the team's launcher, which does everything in the list above for any of the four CLIs:

```bash
cd ~/one                                         # your checkout
swarm/tools/run-role/run-role.sh crm "A handoff for you is waiting in .one-team/walls/coordinator-to-crm/. Act on it per your charter." --cli claude
swarm/tools/run-role/run-role.sh crm "..." --cli codex --dry-run    # print the exact command, start nothing
```

It sets `ONE_REPO`, `ONE_TEAM` and `ONE_WORK` (defaults: the checkout it sits in, `swarm/`, `.one-team/`), starts the
CLI headless in the role folder with the shared rules and charter as instructions, applies the role's command
allow-list (below), and logs the run to `$ONE_WORK/runs/<role>/<time>.log`. Codex reads command rules only from
files, so run `swarm/tools/run-role/run-role.sh --install-codex-rules` once per checkout (and after you edit the
allow-list); without them it refuses to start (exit 3). Full reference:
[`swarm/tools/run-role/README.md`](../../swarm/tools/run-role/README.md).

To watch a role interactively instead (the CLI asks before every command or edit), start the CLI yourself:

```bash
export ONE_REPO=~/one ONE_TEAM=~/one/swarm ONE_WORK=~/one/.one-team ROLE=crm
cd "$ONE_TEAM/roles/$ROLE"

claude --add-dir "$ONE_REPO"
codex --add-dir "$ONE_REPO" -c 'project_doc_fallback_filenames=["CLAUDE.md"]' -c project_doc_max_bytes=65536
gemini --include-directories "$ONE_REPO"
opencode
```

(Pick one.) Then type the work, starting with the "read these first" line above, for example: "... A handoff for
you is waiting in `$ONE_WORK/walls/coordinator-to-crm/`. Act on it per your charter." In an interactive session the
CLI asks you before it runs commands or edits files; that is the safest way to watch a role work the first time.

### Wake roles automatically: the wake gate

`swarm/tools/wake-gate/wake_gate.sh` starts a role when an unanswered handoff addressed to it is waiting (and wakes
the coordinator for a new review `RESULT.json`), at most once at a time per role, within a daily cap. It is a gate,
not a promise in a charter: a timer checks the folder, so "answer your handoffs" holds without anyone remembering
it [SW-11]. Full reference: [`swarm/tools/wake-gate/README.md`](../../swarm/tools/wake-gate/README.md).

`WAKE_DISPATCH` is the command that starts one role. The gate runs it with `bash -c` in the role folder, with
`ROLE`, `TASK` (what is waiting and where the list of files is), `ONE_REPO`, `ONE_TEAM` and `ONE_WORK` set. Keep the
whole value in single quotes so the variables expand when the role starts. Use the launcher:

```bash
WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude'   # or codex, gemini, opencode
```

To run roles on different CLIs, pick the CLI by role in the same line, for example
`--cli "$([ "$ROLE" = reviewer ] && echo codex || echo claude)"`.

Try it before you trust it:

```bash
cd "$ONE_REPO"
swarm/tools/wake-gate/wake_gate.sh --dry-run                                  # what it would wake, and why
WAKE_DISPATCH='printf "[%s]\n" $ROLE "$TASK"' swarm/tools/wake-gate/wake_gate.sh --once-role coordinator
cat "$ONE_WORK/wake-gate/coordinator.out"                                     # the command it would have run
```

Then schedule it. The cron line and a systemd user timer are in the wake gate's README; put your `WAKE_DISPATCH`
and the `ONE_*` variables in that unit. Check the gate's heartbeat (`$ONE_WORK/wake-gate/heartbeat`) from a
different process, for example a second timer that alerts you when it is older than 15 minutes: a stopped gate
looks exactly like a quiet team [SW-10]. If dispatches keep failing (an expired CLI login looks like this), the
gate pauses and leaves one notice in `$ONE_WORK/walls/wake-gate-to-maintainer/`; its README says how to resume.

The gate reads only One handoffs (fields `from`/`to`) and skips any JSON file that has `source` or `target`, so other
tools' task files never wake a role. Keep `$ONE_WORK/walls/` for One handoffs only.

**Permissions in headless runs.** A headless run cannot ask you. `run-role.sh` gives each role a command
allow-list from one file, `swarm/tools/run-role/permissions.json`, rendered into each CLI's own format at start-up
(Claude Code `--settings`, Codex `.rules` files, a Gemini `--policy` file, OpenCode's permission config): file edits
in the checkout are allowed; reading, `git` reads, `pnpm`/`node`/`npx` builds and tests and the team's tools are
allowed; commits for roles that write code; `git push`, remote and branch changes, publishing, `gh`, cloud CLIs,
`ssh` and `curl` are denied. Anything else is refused (on Codex it runs inside its sandbox: no network, writes only in
the checkout). Edit that one file to change what roles may run; never copy the lists per CLI [SW-7].

The allow-list stops mistakes, not a determined agent: an allowed interpreter (`node`, `python3`) can run anything.
The boundary that holds is the next section's separate user with no push credentials.

Approve-everything modes (`bypassPermissions`, `--dangerously-bypass-approvals-and-sandbox`, `yolo`, `--auto`) belong
only in a separate Unix user, container or VM that holds no push credentials and no production keys (next section).

### Keys

- **Agent CLI logins** live in the CLI's own place, never in the checkout: Claude Code's login or
  `ANTHROPIC_API_KEY`; `codex login` or `OPENAI_API_KEY`; Gemini's login or `GEMINI_API_KEY`; OpenCode's
  `opencode auth login` or the provider's variable. Set a spend limit at the provider; the wake gate's
  `WAKE_DAILY_CAP` limits wakes, not tokens.
- **App secrets** stay in `.env.local` (git-ignored; `docs/developer/LOCAL_DEV.md`). Roles load values into a command
  and never print them; to see what a file has, they list names only (`grep -o '^[A-Z_0-9]*=' .env.local`). A secret
  that was printed is a rotated secret.
- **Test mode only.** Payment and messaging providers in test mode or a mock; never live keys in tests.

### Safety

The rules say the maintainer is sovereign over everything that leaves the machine: pushing, publishing, deploying
to production, emailing real people, spending [F-CT-6]. Make that a gate, not only text [SW-11]:

- Run the roles as a **separate Unix user** that owns a clone of your fork and has **no push credentials** (no SSH
  key, no Git host token, no cloud CLI login). The team then cannot push even by mistake; you push from your own
  account after you merge.
- Keep production credentials off that machine or out of that user's reach.
- One dev server per slot (`swarm/tools/devslot/`), and the watchdog (`swarm/tools/devslot/watchdog.sh`) as a
  service, so parallel roles cannot exhaust memory.
- Every CLI can reach the network for the work itself. If you need tighter limits, restrict outbound traffic at
  the firewall for that user.
- Read what the team wrote before you merge ([RUN_A_CHANGE.md](RUN_A_CHANGE.md#8-you-check-and-merge)).

### Several CLIs in one team

Each role can run on a different CLI: pick `--cli` by `$ROLE` in `WAKE_DISPATCH` (example above), or start roles by
hand with different CLIs. Two cautions:

- Run the `reviewer` on a different model family from the author when you can. A reviewer that shares the author's
  model shares more of its blind spots, so its check is less independent [SW-3].
- Rule files are the same for every CLI; only the loading differs (table above). Do not fork the charters per CLI.

## Path A: the included harness

`harness/` is a separate layer of this repository: a small swarm that runs on one server for one client, with a
coordinator, its own default specialist roles, a client-facing connector, a write guard and an installer. Read
[`harness/README.md`](../../harness/README.md), then
[`harness/docs/ARCHITECTURE.md`](../../harness/docs/ARCHITECTURE.md),
[`harness/docs/SELF_HOSTING.md`](../../harness/docs/SELF_HOSTING.md) and
[`harness/docs/HARNESSES.md`](../../harness/docs/HARNESSES.md). It installs and runs **its own default team**
(`harness/payload/seedling/team/`).

**Running the One team under it is not supported in this release.** It is planned. What blocks it, checked in the
shipped harness:

| Blocker | Where | Effect on the One team |
|---|---|---|
| The installer copies only its own team | `harness/payload/install_box.sh` (team copied from `seedling/team/`; an unknown role name stops the install) | There is no way to install `swarm/` as the team |
| The seal keeps only a fixed set of top-level entries in the team folder and three files per role folder | `harness/payload/dispatcher/standing-seal` (`ORG_ALLOWED`) | `theory/` and `tools/` would be moved aside, but the rules cite `$ONE_TEAM/theory/` and run `$ONE_TEAM/tools/` |
| The write guard and the work-plan command accept writes only under the harness's outputs folder (plus a role's `NOTES.md`) | `harness/payload/dispatcher/standing-gate`, `harness/payload/dispatcher/work-plan` | Roles could not write `$ONE_REPO` or `$ONE_WORK`, nor register write sets for packages |
| Putting the checkout under the outputs folder does not fix it | the output quarantine in `harness/payload/dispatcher/box_dispatcher.py` | The quarantine moves every `CLAUDE.md`, `NOTES.md` and `role.json` out of outputs before the GitHub sync sees them, which would strip `swarm/` from the fork |
| Run environments are allow-listed | `harness/payload/dispatcher/harnesses.py` | `ONE_REPO`, `ONE_TEAM`, `ONE_WORK`, `ONE_SITE_REPO` are dropped unless named in `BOX_HARNESS_ENV_PASS` |
| The dispatcher starts only its own task files (field `target`) | `harness/payload/dispatcher/box_dispatcher.py` | One handoffs (field `to`) wake nobody without the wake gate |
| At most `BOX_MAX_CHILDREN` children per role (default 5) | `harness/payload/install_box.sh` | The One coordinator has nine |

What the harness needs before it can run this team (open item, tracked for a later release):

1. **A team-source option** for the installer: install a team from a folder (here `swarm/`), with `theory/`,
   `tools/` and `walls/README.md` sealed as standing files and allowed at the team folder's top level.
2. **A write-root option** for the write guard and `work-plan`: a configured work tree (`$ONE_REPO`) and run-time
   folder (`$ONE_WORK`) outside the outputs folder, writable by roles, never quarantined or synced as client
   output.
3. **`ONE_*` pass-through**: `ONE_REPO`, `ONE_TEAM`, `ONE_WORK`, `ONE_SITE_REPO` set in the harness's environment
   file and passed to every run (for every CLI it supports).
4. A child limit that fits the team (`BOX_MAX_CHILDREN` of at least 9), and either the dispatcher reading One
   handoffs or the wake gate documented as running beside it.

Until then: run the harness for what it is built for, and run the One team standalone (path B). On one machine
they do not share folders: the harness keeps its team under its own install, the One team lives in your checkout.
Do not point the wake gate at the harness's team folder.
