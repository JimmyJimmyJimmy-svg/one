# Contributing to One

Thank you for helping. This page covers how to propose a change, what a change must include, and the sign-off we
ask for. Security problems are not reported here: see [SECURITY.md](SECURITY.md).

## Before you start

- **Bugs**: open an issue with the version (or commit), what you did, what you expected, what happened, and the
  browser or server details that matter. A failing test is the best bug report.
- **Features and larger changes**: open an issue first and describe the problem, not only the solution. A short
  agreement on the approach saves a rewrite.
- **Contract changes** (`packages/contract`): describe the exact type or signature, the flow that needs it, and
  whether it is breaking. Within a major version the contract only grows (see
  [docs/developer/RELEASE.md](docs/developer/RELEASE.md)).

## Making a change

1. Fork, then branch from `main` (`fix/<short-name>`, `feat/<short-name>`).
2. Set up locally: [docs/developer/LOCAL_DEV.md](docs/developer/LOCAL_DEV.md).
3. Keep the change focused: one problem per pull request. Unrelated clean-ups go in their own pull request.
4. Add or update tests (below) and the docs the change affects (`packages/contract/CONTRACT.md` for module-facing
   changes, `docs/developer/` for architecture or operations, `selfhost/one.env.example` for new settings).
5. Add a line to `CHANGELOG.md` under `## Unreleased` when users or self-hosters will notice the change.
6. Open the pull request: what changed, why, how you tested it, and screenshots (desktop and phone width) for UI.

## Tests required

| Change | Required |
|---|---|
| any code | `pnpm typecheck` and `pnpm test` pass |
| logic without UI | unit tests next to the code (`src/<area>/__tests__/*.test.ts`) |
| a migration | `pnpm db:migrate`, `pnpm db:check` and `pnpm test:isolation` pass on a fresh database |
| a user flow or UI | a Playwright spec in `packages/<module>/e2e/` or `tests/`, passing at desktop and mobile |
| a flow across modules | a case in `tests/integration/` |
| `selfhost/` | `bash -n`, shellcheck, and an install into a scratch database |

How to run each: [docs/developer/TESTING.md](docs/developer/TESTING.md). Pull requests with failing checks are not
merged.

## Code style

- TypeScript, strict. Match the style of the file you are editing; keep functions small and names plain.
- Comments say why, not what. No commented-out code.
- Modules follow the boundary rules in `packages/contract/CONTRACT.md` §1 (checked by `pnpm typecheck`): no imports
  of another module, no reads of core tables, cross-module work through events or module calls.
- Every mutation: permission check, then one `ctx.db.tx` with the write, audit entry, search update, realtime signal
  and event.
- Database: every new table in the module's own schema, hardened in the same migration (RELEASE.md, "Migration
  discipline"); applied migrations are never edited.
- UI: use `@one/ui` components and tokens; every page works at 390 px wide without sideways scrolling; one primary
  action per page; plain product language in every user-facing string.
- AI is optional: every feature has a complete path with AI turned off.
- No new npm dependency without a reason in the pull request (size, licence, maintenance). Licences must be
  compatible with Apache-2.0.
- Never commit secrets, `.env` files, real customer data or personal contact details. Test data uses
  `@example.com` addresses and invented names.

## Sign-off (Developer Certificate of Origin)

We use the [Developer Certificate of Origin 1.1](https://developercertificate.org) instead of a contributor licence
agreement. By signing off a commit you certify that you wrote the change, or otherwise have the right to submit it
under the project's licence (Apache-2.0).

Add a `Signed-off-by` line to every commit, with your real name and an email address you use:

```
Signed-off-by: Jane Doe <jane@example.com>
```

`git commit -s` adds it for you. To sign off commits you already made: `git rebase --signoff main`, then force-push
your branch. Pull requests with commits that lack a sign-off cannot be merged.

## Review

A maintainer reviews every pull request; changes to auth, permissions, tenant isolation, migrations or `selfhost/`
get a second reviewer. Expect questions; they are about the code, not about you. Everyone taking part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

One is licensed under Apache-2.0 ([LICENSE](LICENSE)). Contributions are accepted under the same licence.
