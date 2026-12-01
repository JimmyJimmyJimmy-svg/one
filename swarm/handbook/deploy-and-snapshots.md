# Snapshots, deploys and rollback

Several roles edit the same tree at once. A build taken from that tree at a random moment contains whatever was
half-written in that moment. Snapshots turn "the code" into a fixed, named object that tests, reviews and deploys
can all refer to [SW-2, F-CT-12]. Only `core` builds snapshots and deploys staging; other roles ask by handoff.

**What ships and what does not.** The fork ships `selfhost/` for a single-machine install: `selfhost/upgrade.sh`
(backup, check out a ref, build beside the running one, migrate, swap, health check; `--rollback` goes back to the
previous version and its pre-upgrade dump), `selfhost/backup.sh` (nightly via its timer, keeps the newest few,
optional off-box copy), `selfhost/restore.sh` and `selfhost/restore-test.sh`. See `docs/developer/SELF_HOSTING.md`.
The fork ships **no** multi-role snapshot tool and no staging deploy script: those depend on your hosting. The rules
below are **requirements on whatever deploy path you use** (`selfhost/`, your own scripts, or a hosting provider's
pipeline); if your path does not meet one, `core` adds the missing step and says so.

## 1. What a snapshot must be

An immutable copy of `$ONE_REPO` at one moment (a tagged commit works if every role commits; otherwise a copied
directory), identified by its UTC time, with a record of:

- the snapshot id and creation time, and a note of why it was taken and what is in it;
- per package: a hash of its source and the time of its newest file;
- per module: the handoff it relies on (the module's latest "ready" or "done" result) and that handoff's file time.

Keep the last few snapshots plus the one being served.

## 2. When a module may go into a snapshot

A module goes in from the live tree only if it is settled: its newest file is older than its latest done or ready
handoff, checked **at build time**, not when you woke up. Otherwise take that module from the last served snapshot.

- Read the module's handoffs to every role, not only to `core`: a module may announce finished work to a sibling.
- Trust the handoff file's modification time, not only the time in its name.
- Just before building, run the unit tests on the live tree. A fresh failure in a module that has not announced
  anything means it is mid-change: take it from the served snapshot.
- A fix that spans two modules waits for both to settle (with a stated maximum wait) rather than building twice.
- Migrations that only work together go in together or not at all. Keep the list of such pairs in one file and
  check it before every deploy. A past failure: one module's migration without its partner in another module would
  have made "bring back" re-copy records without their history.
- `pnpm typecheck` is at 0 on the snapshot before it is deployed.

## 3. Requirements on a staging deploy

- It deploys a snapshot, never the live tree. An override for emergencies may exist; using it is written down.
- Staging has its own database, used by nothing else. Its schema changes only through a deploy, which applies the
  snapshot's own migrations before the new server takes over. Roles and dev servers use the dev database. A past
  failure: one module's migration on a shared database broke another module's inserts on staging for eight minutes.
  List the staging and production databases in `ONE_PROTECTED_DBS`; `pnpm db:migrate` then refuses them unless the
  deploy step sets `ONE_DEPLOY_MIGRATE=1`.
- Every deploy handoff carries the snapshot id it deployed and the snapshot id it replaced (the rollback target).
- Tests against staging run the snapshot's own `tests/`. A spec written after the snapshot is not there until it is
  copied in.
- After a deploy, run the smoke suite and the speed specs (one rerun allowed on cold caches, `test-rules.md` T-14).
- Old deployments that share a database are retired. An old deployment that still runs its scheduled jobs keeps
  writing to the shared database on old code; pausing and later unpausing one serves its old build immediately,
  scheduled jobs included. Delete it, or clean up its writes straight after.
- If staging sits behind an access code, the routes exempt from it are a short, reasoned list in one file, and a test
  walks the route tree to prove nothing else is exempt. Probe the gate without the code.

## 4. Rollback

- Rolling back = redeploying the recorded previous snapshot (with `selfhost/`: `selfhost/upgrade.sh --rollback`).
  Know the rollback target before you deploy.
- A migration that cannot be undone (dropping a column, rewriting data) is a destructive change: it needs the
  maintainer's go and a backup taken just before, and its handoff says how to restore.

## 5. Backups

- Staging and production databases are backed up on a schedule by a system timer (not by an agent), with a copy off
  the machine, and a restore is tested from that copy (`selfhost/restore-test.sh`). A backup that was never restored
  is a hope, not a backup.
- Before any bulk delete or cleanup on data people review (the demo workspace), export what will be removed and keep
  the export for a week.

## 6. Production

- Production is the maintainer's: no promotion without their go for that build.
- The go names the build (snapshot id) and the rollback target, and any conditions (for example: not indexed by
  search engines yet, forms live, prices rechecked). The deploy handoff confirms each condition with evidence.
- Production uses its own database, never staging's, and its own credentials.

## 7. Evidence in the deploy handoff

```json
"deploy": {
  "snapshot_id": "20260504T101200Z",
  "replaced_snapshot_id": "20260503T221500Z",
  "deploy_path": "selfhost/upgrade.sh | <your script> | <provider pipeline>",
  "modules_from_live": ["crm", "erp"],
  "modules_from_previous": ["marketing"],
  "migrations_applied": ["crm/0013_x.sql"],
  "typecheck_errors": 0,
  "smoke": "passed / failed / skipped counts",
  "perf": "all budgets met (medians in evidence file)",
  "evidence": "path/to/deploy_report.md"
}
```
