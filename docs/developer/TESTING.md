# Testing

Four layers, from fastest to slowest. A change is ready for review when the layers it touches are green.

| Layer | Command | Needs |
|---|---|---|
| Static checks | `pnpm typecheck` | nothing running |
| Unit tests | `pnpm test` | nothing running |
| Database checks | `pnpm db:check`, `pnpm test:isolation` | a migrated database |
| End-to-end | `pnpm e2e` (Playwright) | a running server with test tools on |

## Static checks

`pnpm typecheck` runs, in order:

1. `tsc -p tsconfig.json --noEmit` over the whole repository;
2. `scripts/check-modules.mjs`: the module boundary rules (ARCHITECTURE.md §2), e.g. no imports of another module,
   no role or session changes in module SQL, no reads of core tables;
3. `scripts/check-contract-frozen.mjs`: the frozen contract files match `packages/contract/FROZEN.json` unless the
   contract version was bumped.

`pnpm check:modules` runs step 2 alone.

## Unit tests

```bash
pnpm test
```

Node's built-in test runner (`node --test --experimental-strip-types`) over `packages/core/test/*.test.ts` and every
`packages/*/src/**/__tests__/*.test.ts`, `packages/*/src/**/test/*.test.ts` and `packages/*/test/*.test.ts`.
Unit tests are pure: no database, no network, no server. About twenty integration tests that talk to local mock
servers skip unless `ONE_MOCK_STRIPE_URL`, `ONE_MOCK_TWILIO_URL` or `ONE_MOCKS_SDK_DIR` is set; start the mocks with
`packages/integrations/e2e/mocks/mocks.sh` to run them. Put a module's tests next to the code
(`src/<area>/__tests__/<name>.test.ts`). Some modules have a package script for their own tests:
`pnpm --filter @one/crm test`.

## Database checks

With `ONE_MIGRATION_URL` / `ONE_DATABASE_URL` set (LOCAL_DEV.md):

- `pnpm db:check` lints every migration (tables hardened in the same file, no grants to public roles, no
  `SECURITY DEFINER`) and runs the security self-test over the live schema, without applying anything.
- `pnpm test:isolation` creates two workspaces and a throwaway hardened table, binds a transaction to workspace A
  exactly as `ctx.db.tx` does, and asserts it can neither read nor write workspace B's rows. It cleans up after
  itself. Do not run it while migrations or other DDL run against the same database.

## End-to-end tests (Playwright)

Specs: `tests/**/*.spec.ts` (shell, settings, roles, realtime, mobile layout, cross-module flows in
`tests/integration/`) and `packages/*/e2e/**/*.spec.ts` (each module's own flows). Two projects:
`desktop` (1440x900) and `mobile` (Pixel 7, only tests tagged `@mobile`).

The server under test must have the test tools on (`ONE_DEV_TOOLS=true` and `CRON_SECRET`, never in production):
the suites use them to run due jobs now, read recorded email, and simulate inbound messages and payment results.

```bash
npx playwright install chromium                      # once
pnpm dev                                              # in another terminal, with the LOCAL_DEV.md env
ONE_E2E_URL=http://localhost:3177 CRON_SECRET=<same as the server> pnpm e2e
ONE_E2E_URL=http://localhost:3177 CRON_SECRET=... npx playwright test packages/crm/e2e --project=desktop
ONE_E2E_URL=... CRON_SECRET=... ONE_DEMO_PASSWORD=... npx playwright test tests/integration --project=desktop
```

| Variable | Meaning |
|---|---|
| `ONE_E2E_URL` | server under test (default `http://localhost:3177`) |
| `CRON_SECRET` | same value as the server; needed for the test tools |
| `ONE_DEMO_PASSWORD` | demo account password; specs that need the demo workspace skip without it |
| `ONE_AI_LIVE` | `1` lets a run make real AI calls within the tests' share of the daily allowance |
| `ONE_E2E_KEEP_WORKSPACES` | `1` keeps the workspaces the run created (default: passed tests' workspaces are deleted at the end) |

Run output goes to a per-run directory under the system temp folder (`ONE_PW_OUT`), so parallel suites do not
overwrite each other. A cold dev server compiles each route on first use; `warmUp()` pre-compiles routes before
timing-sensitive steps, and timeouts are generous.

### Helpers (`tests/helpers.ts`)

| Helper | Use |
|---|---|
| `signUpWithWorkspace(page, { apps })` | new user + new workspace with the given apps on; returns `{ user, slug }` |
| `signIn(page, email, password)` | sign in an existing account |
| `drainJobs(request, slug?)` | run due jobs and event deliveries now; pass the slug to touch only your workspace |
| `outboxFor(request, "x@example.com")` | email / SMS / Telegram messages recorded for an address |
| `simulate(request, {...})` | inbound email/SMS/Telegram, delivery feedback, payment status |
| `warmUp(request, paths)` | compile routes before timing-sensitive steps |
| `uid()` | unique suffix for names and slugs |

### Fixture rules

- Every test creates its own workspace (`signUpWithWorkspace`) and never depends on another test's data; only
  specs that need the AI gate use the shared `demo` workspace.
- Test addresses are `@example.com` only. Test email is recorded, not sent.
- Links a real person would click (unsubscribe, payment, invitations) are taken from recorded email or API
  responses, never built by the test.
- Event delivery is asynchronous: between the action and the assertion in another module, call
  `drainJobs(request, slug)` and poll.
- Tests change data only through pages or module APIs, never with SQL.
- Assert cross-module results in the receiving module's own API or page, not in the sender.
- Leftover test workspaces are removed by the cleanup reporter at the end of a run; `scripts/prune-e2e-workspaces.mjs`
  (dry run by default, `--apply` to delete) removes older ones and deletes only workspaces whose slug matches the
  test patterns and whose members all have `@example.com` addresses.

## What to run for a change

| You changed | Run |
|---|---|
| any TypeScript | `pnpm typecheck`, `pnpm test` |
| a migration | `pnpm db:migrate` on a dev database, `pnpm db:check`, `pnpm test:isolation` |
| core services, auth, permissions | the above + `pnpm e2e` |
| a module | the above + `npx playwright test packages/<id>/e2e`, and `tests/integration` if it emits or consumes events |
| UI | the module's e2e at both projects (`--project=desktop --project=mobile`) |
| `selfhost/` | `bash -n selfhost/*.sh`, shellcheck, and an install into a scratch database (RELEASE.md) |
