# Dev slots and the dev-server watchdog

Several roles test against a running dev server. On one machine, more than one or two Next.js dev servers at once
run it out of memory, and a dev server left running for hours leaks. Two small tools keep that in check:

- `devslot.sh`: queue for a slot, start the module's dev server, wait until it answers, run your test command,
  stop the server, free the slot. Roles never start dev servers by hand.
- `watchdog.sh`: a loop that stops dev servers breaking the limits (too many, too large, low free memory, started
  from a banned folder). It is the gate behind the rule; the rule alone was not enough (SW-11).

Both are plain bash on Linux (`flock`, `/proc`, `ps`). macOS: `devslot.sh` works if `flock` is installed
(`brew install flock`); the watchdog needs Linux.

## devslot.sh

```bash
cd $ONE_REPO
swarm/tools/devslot/devslot.sh crm -- npx playwright test packages/crm/e2e --workers=1
swarm/tools/devslot/devslot.sh erp -- swarm/tools/devslot/examples/batch.example.sh erp
```

The command runs in `$ONE_REPO`. When `CRON_SECRET` is not set, devslot loads it from `$ONE_REPO/.env.local`
(`DEVSLOT_ENV_FILE` to change the file; the value is never printed or logged), so e2e runs need no `export`.
In a headless role run (`run-role.sh`), type the tool path in full (the prompt lists it with `$ONE_TEAM` expanded)
and do not start a command with `VAR=value` or `export`: the command allow-list refuses both. Variables the test
needs go inside the command devslot runs (`sh -c '...'`), and devslot loads `CRON_SECRET` from `.env.local` itself.

Your command gets `PORT`, `DEVSLOT_URL` and `DEVSLOT_SLOT` in its environment (point your tests at `DEVSLOT_URL`,
e.g. `ONE_E2E_URL=$DEVSLOT_URL`). The server command gets `PORT` exported too, so a literal `$PORT` in
`DEVSLOT_SERVER_CMD` works: `DEVSLOT_SERVER_CMD='npx next dev -p $PORT'` (single quotes keep it literal for devslot).

Exit codes:

| Code | Meaning |
|---|---|
| your command's | the server was up and ours for the whole run |
| 75 | no slot (or no free port) within `DEVSLOT_WAIT` |
| 76 | the port was already in use before the server started; devslot refuses, because a stray server would answer your tests instead of the one it started |
| 1 | the server did not answer; or it exited after answering; or the port was answered by a process outside the server's session (checked with `ss` when it can see the pid); or the server exited while your command ran (result not trusted, even if your command returned 0) |

A green result therefore means: the port was free, the server devslot started answered, and it was still alive
when your command finished.

| Variable | Default | Meaning |
|---|---|---|
| `ONE_REPO` | current directory | where the server command runs |
| `DEVSLOT_SERVER_CMD` | `pnpm dev:module <module> --only` | server command (One's `dev:module` script starts the shell with one module and stubs the rest) |
| `DEVSLOT_PORT` | module port from `scripts/dev-module.mjs`, else 3000 | port to wait on |
| `DEVSLOT_SLOTS` | 1 | servers allowed at once; raise it on a machine with more memory |
| `DEVSLOT_PORT_STEP` | 100 with your own `DEVSLOT_SERVER_CMD`; 0 with the default command | slot *i* uses port base + *i* x step, so two slots never share a port. The default `dev:module` command has fixed module ports (and one build cache per module), so with it two runs of the same module queue for the port instead |
| `DEVSLOT_DIR` | `<tmp>/one-devslot` | locks, `slot.log` (queue / acquired / released lines) and one server log per slot, `server_<module>_slot<i>.log`; share it across users of the machine |
| `DEVSLOT_ENV_FILE` | `$ONE_REPO/.env.local` | where `CRON_SECRET` is read from when it is not set |
| `DEVSLOT_WAIT` / `DEVSLOT_READY_WAIT` | 5400 / 360 s | queue wait / server start wait |

Pattern for long suites (see `examples/batch.example.sh`): one Playwright run per spec file, `--workers=1`, inside
one slot. Splitting the run keeps the dev server under the watchdog's memory limit.

## watchdog.sh

```bash
swarm/tools/devslot/watchdog.sh --once --dry-run          # what it would stop now (each server listed at most once)
WATCH_BANNED_CWD=/tmp WATCH_EXEMPT_PORT=3190 swarm/tools/devslot/watchdog.sh   # run in the foreground
```

| Variable | Default | Meaning |
|---|---|---|
| `WATCH_COMM` | `^next-server` | process-name regex (matched against `comm`, never the command line) |
| `WATCH_MAX` | 2 | servers allowed at once; the youngest extras are stopped |
| `WATCH_MAX_RSS_MB` | 3584 | stop a server above this resident memory |
| `WATCH_MIN_AVAIL_MB` | 1536 | below this free memory, stop the largest server |
| `WATCH_BANNED_CWD` | off | stop servers started under this folder (e.g. `/tmp` copies of the app) |
| `WATCH_EXEMPT_PORT` | none | never stop the server listening here (your local staging) |
| `WATCH_INTERVAL` / `WATCH_LOG` | 20 s / `<tmp>/one-devslot/watchdog.log` | loop period / log of every stop with reason |

Run it as a service so it survives logouts, for example a systemd user unit:

```ini
# ~/.config/systemd/user/one-devserver-watchdog.service
[Service]
ExecStart=%h/one/swarm/tools/devslot/watchdog.sh
Environment=WATCH_BANNED_CWD=/tmp
Restart=always
[Install]
WantedBy=default.target
```

The limits are starting values for a machine with about 16 GB of memory. Fit them to yours from the log: if the
watchdog stops servers during normal tests, raise the limit or lower `DEVSLOT_SLOTS`; record why.

Tests for both tools (and the wake gate): `swarm/tools/tests/run_tool_tests.sh`. They use a throwaway Python HTTP
server and a renamed copy of `sleep` as fake dev servers, in a temp folder.
