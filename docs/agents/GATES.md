# Gates

A **gate** is a check that blocks a step when a rule is broken. The team relies on gates rather than on rule text:
in every traced recurrence of a defect in the team this layer comes from, the rule written down failed and only a gate
held [SW-11; a finding from one organisation, see its tier in FORMULAS.md]. This page lists
every gate a change passes, in the order it meets them, and says which ones block a merge.

The release ships **no CI configuration**. Every gate below runs where you or a role run it: in the checkout, on a dev
server, or against your staging. If you add CI to your fork, run the automated gates (sections 1 to 4) there too.

## 1. Static checks: `pnpm typecheck`

Runs, in order, and fails on the first problem:

1. `tsc -p tsconfig.json --noEmit` over the whole repository; 0 errors.
2. `scripts/check-modules.mjs` (also `pnpm check:modules`): the module boundary. A module may not import another
   module's package, read another module's schema or core tables, or change database role or session settings.
   Row-level security is a backstop, not a sandbox; this script is what actually holds the boundary.
3. `scripts/check-contract-frozen.mjs`: the frozen contract files (`packages/contract/src/index.ts`,
   `packages/ui/src/types.ts`) match the hashes in `packages/contract/FROZEN.json` unless the contract version was
   bumped. Only `core` bumps it.

Always run `pnpm typecheck`, never `tsc` alone: `tsc` alone skips both gates.

## 2. Unit tests: `pnpm test`

Node's test runner over `packages/core/test/*.test.ts` and every `packages/*/src/**/__tests__/*.test.ts`,
`packages/*/src/**/test/*.test.ts` and `packages/*/test/*.test.ts`. Pure: no database, no network. New pure logic
gets new unit tests. A new regression test must fail on the old code first (test rule T-21) [F-CT-15].

## 3. Database checks

| Command | Gate |
|---|---|
| `pnpm db:migrate --only <pkg> [--upto <file>]` | Applies only your package's pending migrations. Lints first: a `CREATE TABLE` without `one.harden()` in the same file, a grant to a public role, or `SECURITY DEFINER` without the anonymous-role guard fails the run; then runs the hardening self-test across the One schemas. Records each file's checksum: an applied file is immutable. Refuses databases listed in `ONE_PROTECTED_DBS` unless `ONE_DEPLOY_MIGRATE=1` (set only by a deploy step) |
| `pnpm db:check` | The same lint and self-test, applying nothing |
| `pnpm test:isolation` | Proves at the database level that the app role bound to workspace A can neither read nor write workspace B |

Required whenever a change touches tables. Detail: [`swarm/handbook/database-hardening.md`](../../swarm/handbook/database-hardening.md).

## 4. End-to-end specs: `pnpm e2e <spec files>`

Playwright specs for every flow the change touches, at desktop and, for tests tagged `@mobile`, phone width. They need
a running server with the test tools on (`ONE_DEV_TOOLS=true` and `CRON_SECRET`; never in production). Roles run
them through the dev-slot tool so dev servers do not exhaust the machine:

```bash
$ONE_TEAM/tools/devslot/devslot.sh crm -- sh -c 'ONE_E2E_URL=$DEVSLOT_URL npx playwright test packages/crm/e2e/records.spec.ts --workers=1'
```

devslot runs the command in `$ONE_REPO` and loads `CRON_SECRET` from `.env.local` (never printed).
In a headless role run (`run-role.sh`), type the tool path in full (the prompt lists it with `$ONE_TEAM` expanded)
and do not start a command with `VAR=value` or `export`: the command allow-list refuses both. Variables the test
needs go inside the command devslot runs (`sh -c '...'`), and devslot loads `CRON_SECRET` from `.env.local` itself.

Speed budgets live in `tests/perf.spec.ts` and run against staging (median of five, all five reported; one rerun on a
cold cache, a second miss is a regression). Test rules T-1 to T-21:
[`swarm/handbook/test-rules.md`](../../swarm/handbook/test-rules.md). Commands and variables:
[`docs/developer/TESTING.md`](../developer/TESTING.md).

A green suite is necessary, not sufficient. Independent user-level checks keep finding what suites miss (a guest
reading records they did not own, invoices with no usable customer) [SA-2b].

## 5. Independent review

Every done claim needs a verdict from a session that did not build the work. The reviewer writes
`$ONE_WORK/reviews/<UTC>_<slug>/{REPORT.md, verdicts.json, RESULT.json, evidence/}`
([HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#independent-review)). Which review, and the evidence object the
result handoff must then carry:

| Review | Applies to | Method | Evidence object in the result |
|---|---|---|---|
| Adversarial | function, permissions, security, data; site and content changes | [`review-adversarial.md`](../../swarm/handbook/review-adversarial.md): try to break it as a careless user, a hostile user and a pedantic expert. App axes: function, undo and teardown, permissions (replay the request with a lower role), tenant isolation, secrets, errors, money, cross-module effects, speed | `adversarial_review` |
| Design-pro | anything a person sees: a screen, the shell, the product site | [`review-design-pro.md`](../../swarm/handbook/review-design-pro.md) plus the general design handbook `harness/payload/seedling/team/handbook/design.md`: screens at 1440x900, 768x1024 and 390x844 (plus 320 and 1024 for overflow), every state, light and dark, by a model that can read images. Mechanical pass first with `swarm/tools/capture/` and `node harness/payload/visual-check/visual-check.mjs <url>` (a standalone script; needs the `playwright-core` package) | `design_pro_review` |
| End-to-end verification | any flow that reaches a person: forms, email, sign-in, invitations, connections, credential env vars, cross-module flows | [`end-to-end-verification.md`](../../swarm/handbook/end-to-end-verification.md): run it exactly as that person will, against the deployed build, with their kind of input; check stored rows column by column and delivery in the provider's log | `e2e_evidence` |
| Database hardening | any change that adds or changes tables | section 3 above, plus [`database-hardening.md`](../../swarm/handbook/database-hardening.md) | `db_hardening_evidence` |
| Content citation check | product pages and comparison articles | `swarm/tools/content-pipeline/` stage 5: the reviewer writes `verdicts.jsonl`; `apply_verdicts.mjs` refuses a checker session equal to the researcher's | per the content charter |

Verdicts: **PASS**, **PASS WITH FIXES**, **NOT YET** or **FAIL** (the adversarial page uses SHIP / SHIP WITH FIXES /
NOT YET for the same scale). Findings are **blocker** (data loss, a security or privacy leak, wrong money, a main
flow broken), **major** (a flow works only partly, a wrong permission, misleading text) or **minor** (polish). At most
five rounds. Function and design reviews are separate and may run in parallel on the same frozen build, each with its
own test-workspace prefix.

Undo, teardown and delete paths always get their own check on data the author never touched: the author's own pass
of them is a claim, not evidence. A past failure: a connector's own run said "disconnect and remove data" worked; an
independent run on an untouched import found 31 of 35 records left behind.

## 6. Snapshot and deploy

Staging is deployed only from a **snapshot** (an immutable, identified copy of the tree; a commit id works when every
role commits), never from the live tree while roles edit it. Only `core` builds snapshots and deploys staging. The
deploy handoff carries a `deploy` object: the snapshot id, the snapshot it replaced (the rollback target), which
modules came from the live tree and which from the previous snapshot, migrations applied, typecheck errors (0), smoke
and speed results. Production needs your go for that build and a rollback id.

The release ships `selfhost/` for a single machine (`upgrade.sh` with `--rollback`, `backup.sh`, `restore.sh`,
`restore-test.sh`) and **no** multi-role snapshot builder or staging deploy script; those depend on your hosting. The
requirements are in [`deploy-and-snapshots.md`](../../swarm/handbook/deploy-and-snapshots.md). If your path does
not meet one, building the missing step is `core`'s job.

## 7. Content gates (content and site roles)

`$ONE_TEAM/tools/content-pipeline/run_all.sh <page> [--verdicts]` (content folder: `$ONE_SITE_REPO/content`, or
`CONTENT_DIR` when you run it by hand) runs the offline content
gates over a page (claim log tied to saved sources and verbatim quotes, page shape, references, product facts,
numbers, vocabulary, uniqueness, the same vendor fact answered the same way across pages; `--verdicts` adds the check
that every claim used has an independent checker's PASS). After changing a gate, run
`node swarm/tools/content-pipeline/fixtures/run_fixtures.mjs`: every gate must pass the good fixture page and fail its
defect. Detail: [`swarm/tools/content-pipeline/README.md`](../../swarm/tools/content-pipeline/README.md).

## 8. Release gates

The checks the One maintainers run before publishing this repository (leak, secret and price scans over the exported
tree) are not part of the release. For your own releases, `docs/developer/RELEASE.md` lists the release checklist
(typecheck, tests, migrations on a scratch database, build, end to end, `bash -n` and shellcheck on `selfhost/`, a
self-host install on a clean machine). If you publish your fork, add a secret scanner of your choice to that list.

## What blocks a merge

You merge; these are the conditions the team holds itself to before asking you to:

| Blocks | Why |
|---|---|
| `pnpm typecheck` not at 0 (including the module and contract gates) | the tree must typecheck before any snapshot |
| `pnpm test` red | |
| e2e specs for the touched flows red, or not run | |
| a migration that fails `pnpm db:check`, or a table change without `pnpm test:isolation` green | a table without its protections is readable by the wrong workspace from the moment it exists |
| no independent review, or a verdict of NOT YET / FAIL | the author never grades its own work [SA-2b] |
| any open **blocker** or **major** finding | majors are fixed in the cycle, or each one is listed for you with a proposed resolution |
| a done result without the evidence object its handbook page asks for | the coordinator sends it back |
| a write outside the role's write set (check with `git diff --stat main...HEAD`) | one owner per file [SA-1] |
| a secret, `.env` file or real person's data in the diff | |
| for UI: no `design_pro_review`; for flows that reach a person: no `e2e_evidence` | |

Minor findings do not block. They go on your list with the reviewer's words.

A change that ships to production also needs: a snapshot id, a rollback id, a staging deploy from that snapshot with
smoke and speed specs green, and your explicit go.
