# Self-hosting One

Two supported ways to run One in production:

- **A. Your own Linux server** with Postgres, systemd and a reverse proxy. `selfhost/install.sh` does the work.
- **B. Vercel (or a similar Node host) plus any Postgres 16+.** Described at the end.

Everything is configured through environment variables; nothing in the code points at a particular host or cloud.

## What you need

- Linux with systemd (Debian 12, Ubuntu 22.04+ or similar), 2 GB RAM or more (the build needs it), 5 GB disk.
- Node.js 22.9 or newer, and pnpm (or corepack, which ships with Node).
- Postgres 16 or newer on the same machine or reachable over the network, plus the client tools (`psql`, `pg_dump`,
  `pg_restore`) in the same major version. On Debian/Ubuntu: `apt install postgresql postgresql-client`.
- A domain name pointing at the server and a TLS reverse proxy (Caddy or nginx; examples in `selfhost/proxy/`).
  Sign-in cookies require HTTPS on any host other than `localhost`.

## A. Your own server

### Install

```bash
git clone <your fork or the release> /opt/one   # any directory; it becomes ONE_REPO
cd /opt/one
ONE_APP_URL=https://one.example.com selfhost/install.sh            # as the account that will run One
# or, as root, with system units and a dedicated account:
sudo ONE_APP_URL=https://one.example.com selfhost/install.sh --system --service-user one
```

The script, step by step (every step can be re-run safely; `selfhost/install.sh --help` lists the options):

1. Checks Node.js, pnpm, the Postgres client tools, curl, and that the Postgres server is version 16 or newer.
2. Writes the env file (`~/.config/one/one.env`, or `/etc/one/one.env` with `--system`; mode 0600) from
   `selfhost/one.env.example`, with a new `ONE_SECRET_KEY`, `CRON_SECRET` and database password. An existing env file
   is kept as it is.
3. Creates the database objects One needs, as a Postgres administrator:
   - the roles in `selfhost/sql/roles.sql` (`one_app`, `anon`, `authenticated`, and `postgres` if missing; none can
     log in);
   - the login role `ONE_DB_USER` (default `one`) with `BYPASSRLS` and `CREATEDB`, allowed to switch to `one_app`;
   - the database `ONE_DB_NAME` (default `one`) owned by that role, with access for others revoked.
   Administrator access is taken from `ONE_PG_ADMIN_URL` if set; when run as root, from the local `postgres`
   account; otherwise from psql's own settings (`PGHOST`, `PGUSER`, `~/.pgpass`).
4. Runs `pnpm install --frozen-lockfile`, builds the app into `apps/web/.next-build`, and applies the database
   migrations (`scripts/migrate.mjs`, which ends with a security self-test of every table).
5. With `--demo`, loads a demo workspace (see "Demo data").
6. Installs and starts three systemd units (user units by default, system units with `--system`):

   | Unit | What it runs |
   |---|---|
   | `one.service` | `selfhost/run-server.sh`: the web server on `ONE_HOST:ONE_PORT` (default `127.0.0.1:3177`), restarted on exit |
   | `one-cron.timer` -> `one-cron.service` | `selfhost/cron-tick.sh` every 5 minutes: jobs, scheduled tasks, event deliveries |
   | `one-backup.timer` -> `one-backup.service` | `selfhost/backup.sh` nightly at 03:15 (plus up to 15 minutes) |

7. Waits until `GET /api/health` answers.

User units stop when you log out unless lingering is on: `sudo loginctl enable-linger <account>`.

Useful options: `--skip-db` (you created roles and database yourself), `--no-units` (supervise
`selfhost/run-server.sh` with something else), `--render-units DIR` (write the units somewhere to review them).

### HTTPS

The server listens on loopback only. Put a reverse proxy in front:

- **Caddy**: `selfhost/proxy/Caddyfile.example` (gets certificates itself). Set `ONE_COMPRESS=false` in the env
  file, since Caddy compresses.
- **nginx**: `selfhost/proxy/nginx.conf.example` (WebSocket upgrade, no buffering for live updates, long reads).

Then set `ONE_APP_URL=https://<your domain>` in the env file and restart: `systemctl --user restart one`
(or `sudo systemctl restart one` for a system install).

### First steps after install

1. Open `ONE_APP_URL`, sign up, create your workspace.
2. Once your team has accounts, set `ONE_OPEN_SIGNUP=false` and restart; invite further people from Settings.
3. Configure email (below), otherwise notifications and invitations are only recorded, not sent.

### Settings

`selfhost/one.env.example` documents every setting. The ones you are most likely to change:

| Setting | Meaning |
|---|---|
| `ONE_APP_URL` | public URL, used in links and emails |
| `ONE_EMAIL_MODE`, `RESEND_API_KEY`, `ONE_EMAIL_FROM` | `log` (default, nothing sent) or `resend` with an API key and a verified sender address |
| `ONE_INBOUND_DOMAIN`, `ONE_INBOUND_SECRET` | receive replies to One's emails (point the provider's inbound webhook at `/api/core/inbound/email`) |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`, `ONE_AI_PROVIDER`, `ONE_AI_DAILY_TOKEN_CAP` | AI features (optional) |
| `ONE_INTEGRATIONS` | `1` turns on the Integrations app |
| `ONE_NOINDEX` | `true` asks search engines not to index the instance (private or test instances) |
| `ONE_ACCESS_CODE` | a shared code every browser must enter once (test instances) |
| `ONE_SERVER` | `ws` (default: live updates over WebSocket, falls back to server-sent events) or `next` |
| `ONE_DB_POOL` | database connections per server process (default 8) |

Restart `one.service` after every change. `ONE_SECRET_KEY` encrypts stored secrets: back it up with the env file and
never change it on a running instance.

### Turning on AI

AI is off for every workspace until the server has a provider key **and** the workspace is allowed to use it. There
is no admin screen for this yet; use SQL as the app role (values from the env file):

```bash
psql "$ONE_DATABASE_URL" -c "update one.workspaces set ai_enabled = true where slug = '<your-workspace-slug>'"
```

`ONE_AI_DAILY_TOKEN_CAP` (default 300000 tokens per workspace per UTC day) limits spend; `0` turns AI off everywhere.

### Demo data

`selfhost/install.sh --demo` (or later: `selfhost/install.sh --demo --skip-deps --skip-build --skip-migrate`) starts a
temporary server on `127.0.0.1:$((ONE_PORT + 100))` with the test tools on, creates the workspace `demo`
("Northwind Studio", every app on, sample records) with the accounts `demo-owner@example.com` and
`demo-member@example.com`, and stops the temporary server. The password is `ONE_DEMO_PASSWORD` if you set it,
else a generated one written to `demo-password` next to the env file (mode 0600). The production server never has
the test tools on.

### Logs and status

```bash
systemctl --user status one one-cron.timer one-backup.timer      # drop --user (and add sudo) for a system install
journalctl --user -u one -f                                     # server log
journalctl --user -u one-cron -n 20                             # last scheduler ticks ({"enqueued","ran","failed"})
curl -s http://127.0.0.1:3177/api/health                       # {"ok":true,"contract":"<version>"}
```

### Backups

`selfhost/backup.sh` (run nightly by `one-backup.timer`):

1. dumps every One schema (`one`, `one_*`) with `pg_dump -Fc` into `ONE_BACKUP_DIR` (default
   `~/.local/share/one/backups`, or `/var/backups/one`; files mode 0600);
2. keeps the newest `ONE_BACKUP_KEEP` dumps (default 7);
3. with `ONE_BACKUP_VERIFY=1` (default) runs the restore test on the new dump;
4. with `ONE_BACKUP_OFFBOX_CMD` set, copies the dump off the machine, e.g.
   `ONE_BACKUP_OFFBOX_CMD="rclone copy {file} offsite:one-backups"` or `"scp {file} backup@backup.example.com:one/"`.

A backup on the same disk does not survive the loss of the machine: configure the off-machine copy. Also keep a copy
of the env file somewhere safe; without `ONE_SECRET_KEY` stored secrets cannot be decrypted.

**Restore test.** `selfhost/restore-test.sh [dump]` restores a dump (default: the newest) into a scratch database
`<ONE_DB_NAME>_restore_test`, checks that it contains the same set of tables as the live database, reports row
counts, and drops the scratch database. It only reads the live database. Run it by hand after changing anything
about backups.

**Restore.** `selfhost/restore.sh <dump> --yes` replaces all One data: it stops `one.service` and the scheduler,
drops the One schemas, restores the dump, starts the services again and waits for health. Everything written after
the dump is lost.

### Upgrades

```bash
selfhost/upgrade.sh                  # fast-forward the current branch
selfhost/upgrade.sh --ref v1.4.0     # or check out a tag / commit
```

Steps: a backup (recorded as the pre-upgrade dump), record the current commit, fetch and check out the new
version, install dependencies, build into `apps/web/.next-build` and apply new migrations while the old version keeps
serving, then stop the server, swap the new build in (the old one is kept as `.next-prev`), start, and check health.
Migrations only add to the schema, so the old version keeps working against the migrated database until the swap.
Read the release notes (CHANGELOG.md) before upgrading across a major version.

**Rollback.** `selfhost/upgrade.sh --rollback --yes` checks out the recorded previous commit, rebuilds, stops the
server, restores the pre-upgrade dump, and starts the previous version. Data written since the upgrade is lost. Add
`--restore-db=no` to keep the current database when the upgrade added no migrations.

A checkout that is not a git repository (a release archive): replace the files, then run
`selfhost/upgrade.sh --no-fetch`; roll back by putting the old files back and running it again.

### Manual setup (without install.sh)

If you prefer to do it by hand, the minimum is:

1. Postgres: run `selfhost/sql/roles.sql` as a superuser; create a login role with `BYPASSRLS` (and `CREATEDB` for the
   restore test), `grant one_app to <role> with admin true, set true, inherit false`, and a database it owns.
2. Env file: copy `selfhost/one.env.example`, fill in the database settings and connection strings, and generate
   `ONE_SECRET_KEY` and `CRON_SECRET` (e.g. `openssl rand -hex 32`).
3. `pnpm install --frozen-lockfile`; `node --env-file=<env> scripts/migrate.mjs`.
4. Build: `cd apps/web && NODE_ENV=production NEXT_PUBLIC_ONE_REALTIME_WS=1 ONE_DIST_DIR=.next-live npx next build`.
5. Run `selfhost/run-server.sh` under any supervisor with `ONE_ENV_FILE=<env>`, and call
   `selfhost/cron-tick.sh` (or `GET /api/core/cron` with `Authorization: Bearer $CRON_SECRET`) every 5 minutes.

## B. Vercel (or another Node host) plus any Postgres

1. **Database.** Any Postgres 16+ (hosted or your own). The role the app connects as must own the One schemas, bypass
   row-level security, and be allowed to switch to `one_app`. As an administrator, run `selfhost/sql/roles.sql`, then
   either use the provider's owner role if it already has `BYPASSRLS`, or create one:
   `create role one login password '...' bypassrls; grant one_app to one with admin true, set true, inherit false;`
   and a database owned by it. Some hosted services do not let you grant `BYPASSRLS`; One cannot run there.
2. **Migrations** run from your machine or CI, never from the build:
   `ONE_MIGRATION_URL=postgres://...  ONE_DB_SSL=require node scripts/migrate.mjs`. Use a direct or session-mode
   connection for migrations.
3. **Project.** Import the repository; set the root directory to `apps/web` (Vercel reads `vercel.json` from the root
   directory and installs the whole pnpm workspace), install command `pnpm install`, build
   command `next build` (framework preset Next.js). `apps/web/vercel.json` already schedules `/api/core/cron` every
   5 minutes; Vercel sends `Authorization: Bearer $CRON_SECRET` when the `CRON_SECRET` variable is set. On another
   host, schedule the call yourself.
4. **Environment variables**: `ONE_DATABASE_URL` (behind a transaction-mode pooler: leave `ONE_DB_PREPARE` unset;
   direct or session pooler: `ONE_DB_PREPARE=1`), `ONE_SECRET_KEY`, `CRON_SECRET`, `ONE_APP_URL`, `ONE_NOINDEX=false`,
   `ONE_ENV=production`, plus email and AI settings as needed (see `selfhost/one.env.example`). Leave `ONE_DB_SSL`
   unset (TLS required). Do not set `NEXT_PUBLIC_ONE_REALTIME_WS`: serverless hosts do not serve WebSockets; live
   updates use server-sent events.
5. **Function time.** The scheduler endpoint may run for up to 60 seconds (`maxDuration = 60`); your plan must allow it.
6. **Backups.** Use your database provider's backups, or run `selfhost/backup.sh` from any machine with an env file
   that holds the database settings (`ONE_DB_HOST`, `ONE_DB_PORT`, `ONE_DB_NAME`, `ONE_DB_USER`, `ONE_DB_PASSWORD`,
   `ONE_DB_SSL=require`, `ONE_BACKUP_DIR`).
