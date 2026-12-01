# Releases

## Versioning

One uses [semantic versioning](https://semver.org) for the product, tagged in git as `vMAJOR.MINOR.PATCH`:

- **PATCH**: fixes only; no new migrations except fixes that are safe to apply on any installation.
- **MINOR**: new features, new migrations that only add (tables, columns, indexes), additive contract changes.
- **MAJOR**: anything a self-hoster or module author must act on: a migration that removes or rewrites data, a
  removed or renamed setting, a breaking contract change, a new minimum version of Node.js or Postgres.

The module contract has its own version, `CONTRACT_VERSION` in `packages/contract/src/index.ts`, reported by
`GET /api/health`. It changes only additively within a major version; each change is listed in
`packages/contract/CONTRACT.md` ("What changed in vX.Y") and recorded in `packages/contract/FROZEN.json` (the
checksums `pnpm typecheck` compares). A breaking contract change needs a major product release.

## Changelog

`CHANGELOG.md` in the repository root, newest first, one section per release:

```
## v1.4.0 - 2026-12-15
### Added       user-visible features, new settings (with their default)
### Changed     behaviour changes
### Fixed
### Migrations  every new migration file, one line each, and whether it is slow on large tables
### Upgrade notes  anything to do before or after selfhost/upgrade.sh (new required setting, manual step)
```

Every pull request that changes behaviour adds a line under an `## Unreleased` heading; the release renames it.

## Migration discipline

Self-hosted installations upgrade on their own schedule, so the database must move forward safely:

1. **Immutable once applied.** `scripts/migrate.mjs` records each file's sha256 in `one.schema_migrations` and refuses
   to run when an applied file changed. Fix a mistake with a new migration.
2. **Additive by default.** Add tables, columns (nullable or with a default), indexes. The previous release must keep
   working against the migrated database, because `selfhost/upgrade.sh` migrates before it swaps the new build in.
3. **Removal in two releases.** First release: stop using the column or table. A later release: drop it, listed under
   "Migrations" and "Upgrade notes".
4. **Hardened in the same file.** Every new table: `workspace_id ... references one.workspaces(id) on delete cascade`
   and `select one.harden('<schema>', '<table>')`. The runner rejects the file otherwise and self-tests every table
   after applying.
5. **Own schema only.** A module's migrations live in `packages/<module>/migrations/` and touch only `one_<module>`
   (checked by `pnpm typecheck`).
6. **Safe to re-run.** Use `create ... if not exists`, `drop policy if exists`, guarded `do $$ ... $$` blocks.
7. **Large tables.** Create indexes `concurrently` in a migration of their own when a table can be large, and say so
   in the changelog.
8. **Tested on a copy.** Apply new migrations to a restored copy of a realistic database before release (below).

## Cutting a release

From a clean checkout of `main`:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm db:migrate && pnpm db:check && pnpm test:isolation     # against a fresh scratch database
pnpm build
# end-to-end against the built app, test tools on (TESTING.md)
ONE_E2E_URL=http://localhost:3177 CRON_SECRET=... pnpm e2e
bash -n selfhost/*.sh && shellcheck selfhost/*.sh
```

Then check the self-host path end to end on a clean machine or container with Postgres 16 and 17:

1. `selfhost/install.sh --demo` on an empty server; `/api/health` answers; you can sign in to the demo workspace.
2. `selfhost/backup.sh` succeeds and its restore test passes.
3. Upgrade from the previous release: install the previous tag, `selfhost/upgrade.sh --ref <new tag>`; health is
   green, data is still there. Then `selfhost/upgrade.sh --rollback --yes` brings the previous version back.

When all pass:

1. Move the `## Unreleased` entries in `CHANGELOG.md` under the new version and date; bump `version` in
   `apps/web/package.json` (and in `packages/contract/package.json` when the contract changed).
2. Commit (`git commit -s -m "Release vX.Y.Z"`), tag (`git tag -s vX.Y.Z -m "One vX.Y.Z"`), push the commit and the tag.
3. Publish the release notes from the changelog section, with the upgrade notes first.

Security fixes are released as a patch on the latest release, announced in the release notes once users have had a
chance to upgrade (see SECURITY.md).
