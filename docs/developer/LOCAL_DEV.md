# Local development

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | 22.9 or newer | scripts use `--env-file-if-exists` and `--experimental-strip-types` |
| pnpm | the version in `package.json` `packageManager` | `corepack enable` installs it; `npx pnpm@<version>` works too |
| Postgres | 16 or newer (17 recommended) | local server, a container, or a hosted database |
| Playwright browsers | for end-to-end tests only | `npx playwright install chromium` |

## 1. Install dependencies

```bash
git clone <your fork> one && cd one
pnpm install
```

## 2. Create a development database

The migrations expect a few roles to exist (see ARCHITECTURE.md §4). On a local Postgres, as a superuser:

```bash
psql -d postgres -f selfhost/sql/roles.sql
psql -d postgres <<'SQL'
create role one_dev login password 'dev-password-change-me' bypassrls createdb;
grant one_app to one_dev with admin true, set true, inherit false;
create database one_dev owner one_dev;
SQL
```

With Docker instead of a local server:

```bash
docker run -d --name one-pg -e POSTGRES_PASSWORD=dev -p 127.0.0.1:5432:5432 postgres:17
docker exec -i one-pg psql -U postgres -d postgres < selfhost/sql/roles.sql
docker exec -i one-pg psql -U postgres -d postgres -c "create role one_dev login password 'dev-password-change-me' bypassrls createdb" \
  -c "grant one_app to one_dev with admin true, set true, inherit false" -c "create database one_dev owner one_dev"
```

## 3. Environment

The dev server reads `apps/web/.env.local`; the root scripts (`db:migrate`, `test:isolation`) read `.env.local` in the
repository root. Both files are ignored by git. Create the root one and link the other to it:

```bash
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
chmod 600 .env.local
ln -s ../../.env.local apps/web/.env.local
```

Notes:

- `ONE_SECRET_KEY` may stay unset in development (a fixed development key is used). A production server
  (`NODE_ENV=production`) without it still starts and answers `/api/health`, but every request that needs the key
  fails with a 500, including the demo seed; set it (`openssl rand -hex 32`) before running a production build.
- `ONE_DEV_TOOLS=true` turns on the test tools the end-to-end suites use (job drain, outbox viewer, inbound
  simulator, demo seed); they also need `CRON_SECRET`. Never set it on a production server.
- `ONE_EMAIL_MODE=log` records email in the database instead of sending it.
- AI is off until you set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` and open the gate for a workspace (SELF_HOSTING.md,
  "Turning on AI").
- The full list of settings, with comments, is `selfhost/one.env.example`.

## 4. Migrate and check

```bash
pnpm db:migrate      # apply pending migrations (core first, then each module), then the security self-test
pnpm db:check        # lint + self-test only, applies nothing
pnpm typecheck       # TypeScript for the whole repo + module boundary check + contract freeze check
```

## 5. Run

```bash
pnpm dev             # the whole app on http://localhost:3177
```

Open http://localhost:3177, sign up, create a workspace. For a filled-in demo workspace, with the dev server
running:

```bash
CRON_SECRET=dev-cron-secret-0123456789abcdef ONE_DEMO_PASSWORD=choose-a-password-12 pnpm db:seed
```

This creates the `demo` workspace with every app on and the accounts `demo-owner@example.com` and
`demo-member@example.com` (password = `ONE_DEMO_PASSWORD`, at least 12 characters).

Background jobs and scheduled tasks run when something calls the scheduler. In development, call it by hand when you
need it:

```bash
export CRON_SECRET=dev-cron-secret-0123456789abcdef   # the value from .env.local
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3177/api/core/cron
```

## 6. Working on one module

`pnpm dev:module <id>` starts a dev server for one module with its own build cache (`apps/web/.next-<id>`), so
several can run side by side:

| id | port |
|---|---|
| core | 3177 |
| crm | 3178 |
| erp | 3179 |
| marketing | 3180 |
| messaging | 3181 |
| integrations | 3182 |

`pnpm dev:module erp --only` replaces every other module with an empty stub (`ONE_STUB_MODULES`), so unfinished
work elsewhere cannot break your server and compiles are faster. `pnpm dev:module core --only` is the shell with no
modules. The Integrations module is registered only when `ONE_INTEGRATIONS=1` (`dev:module integrations` sets it).

Start from `packages/contract/CONTRACT.md`: it is the module author guide (package layout, the definition, the
runtime context, database conventions).

## 7. Adding a migration

1. Add `packages/<module>/migrations/NNNN_short_name.sql` (next number, lower case, underscores).
2. New tables: in your module's schema, with `workspace_id ... references one.workspaces(id) on delete cascade`, and
   `select one.harden('one_<module>', '<table>');` in the same file.
3. `pnpm db:migrate`. An applied file is immutable (its checksum is recorded): to change it, add a new file.

More in RELEASE.md, "Migration discipline".
