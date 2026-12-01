# One

One is a free, open-source workspace where a business runs sales (CRM), operations and finance (ERP), marketing and
team chat in one app, instead of stitching separate tools together. This repository also contains the team of AI
agents that builds and maintains One, so you can run both on your own machine, plus a server harness for running agent
teams.

| Folder | What it is |
|---|---|
| `apps/`, `packages/` | The app: a Next.js (App Router, TypeScript) shell and one package per module (`core`, `ui`, `contract`, `crm`, `erp`, `marketing`, `messaging`, `integrations`), on one Postgres database |
| `selfhost/` | Install, run, back up and upgrade One on your own Linux server |
| `swarm/` | The agent team: shared rules, a charter per role, review checklists, tools, and the theory the rules rely on |
| `harness/` | A server harness for agent teams: per-role sessions, several agent CLIs, a key proxy, an installer (runs its own default team; see below) |
| `docs/developer/` | Architecture, local development, self-hosting, testing, releases |
| `docs/agents/` | How the agent team works and how to run a change through it |

## Quick start (local development)

Requirements: Node.js 22.9 or newer, Postgres 16 or newer (17 recommended), and `pnpm` (run through `npx`, no global
install needed). The full steps, with a Docker variant for Postgres, are in
[docs/developer/LOCAL_DEV.md](docs/developer/LOCAL_DEV.md); this is the short form on a local Postgres:

```bash
npx pnpm@10.34.9 install

# database roles and a development database (as a Postgres superuser; for a server that is not on
# 127.0.0.1:5432, set PGHOST/PGPORT for psql and change the host and port in the two URLs below)
psql -d postgres -f selfhost/sql/roles.sql
psql -d postgres -c "create role one_dev login password 'dev-password-change-me' bypassrls createdb" \
  -c "grant one_app to one_dev with admin true, set true, inherit false" -c "create database one_dev owner one_dev"

# settings: the root scripts read .env.local, the dev server reads apps/web/.env.local (a link to the same file)
cat > .env.local <<'EOF'
ONE_DATABASE_URL=postgres://one_dev:dev-password-change-me@127.0.0.1:5432/one_dev
ONE_MIGRATION_URL=postgres://one_dev:dev-password-change-me@127.0.0.1:5432/one_dev
ONE_DB_SSL=disable
ONE_DB_PREPARE=1
ONE_APP_URL=http://localhost:3177
CRON_SECRET=dev-cron-secret-0123456789abcdef
ONE_DEV_TOOLS=true
ONE_EMAIL_MODE=log
EOF
chmod 600 .env.local && ln -s ../../.env.local apps/web/.env.local

npx pnpm db:migrate
npx pnpm dev                                    # http://localhost:3177
```

Optional demo workspace, in a second terminal while the dev server runs:
`CRON_SECRET=dev-cron-secret-0123456789abcdef ONE_DEMO_PASSWORD=choose-a-password-12 npx pnpm db:seed`.
Tests: `npx pnpm typecheck`, `npx pnpm test`, `npx pnpm test:isolation`, `npx playwright test` (see
[docs/developer/TESTING.md](docs/developer/TESTING.md)). `pnpm dev` and `pnpm build` share `apps/web/.next`, so a dev
run replaces a production build.

## Run it on your own server

[selfhost/README.md](selfhost/README.md) installs One with one command on a Linux server with Postgres, including
systemd services, HTTPS through a reverse proxy, nightly backups with a restore test, and upgrade and rollback steps.
[docs/developer/SELF_HOSTING.md](docs/developer/SELF_HOSTING.md) explains the choices.

## Run the agent team

The team in `swarm/` can maintain your fork: fix bugs, build features, review each other's work, and keep the site and
docs current. You stay in charge of anything that leaves your machine. Start with
[docs/agents/HOW_THE_SWARM_WORKS.md](docs/agents/HOW_THE_SWARM_WORKS.md), then
[docs/agents/RUN_A_CHANGE.md](docs/agents/RUN_A_CHANGE.md). In this release you run the roles with an agent CLI of
your choice (Claude Code, Codex, Gemini CLI or OpenCode) in your checkout, by hand or woken by the included wake gate
([docs/agents/HARNESS_SETUP.md](docs/agents/HARNESS_SETUP.md)). Running the One team under the included harness is not
supported yet; that page says why and what is planned.

## Licence, security, contributing

Apache License 2.0 for everything in this repository ([LICENSE](LICENSE), [NOTICE](NOTICE)). Third-party licences:
[THIRD_PARTY.md](THIRD_PARTY.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
Contributions are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

One is built and maintained by 8020Perform Inc. (operating as Metatron), which also runs a hosted version at https://oneapp.metatron.to.
