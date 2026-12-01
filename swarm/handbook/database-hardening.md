# Database hardening (every new table)

One keeps every business's data in one Postgres database, separated by workspace. A table created without its
protections is readable by the wrong workspace, or by anyone holding a public database key, from the moment it
exists. So hardening happens **in the same migration that creates the table**, never "in the next one" [F-CT-12].

## 1. What every new table gets

1. **Row-level security on and forced, with a tenant policy.** In a migration, `select one.harden('<schema>',
   '<table>');` does all of it: enables and forces RLS, adds the `tenant_isolation` policy
   (`workspace_id = one.current_workspace_id()`), revokes everything from `public`, `anon` and `authenticated`, and
   grants only row operations to the app role. Every workspace-scoped table has a `workspace_id` column that cascades
   from `one.workspaces`, so deleting a workspace is one statement.
2. **A module schema is hardened once** with `select one.harden_schema('<schema>');` (revokes schema access and
   default privileges from public roles).
3. **No grants to `anon`, `authenticated` or `public`, ever.** If something must be public (a pricing list, a public
   form), serve it through a route that reads only safe columns; never open a table.
4. **Private tables** (tokens, credentials, internal state, the migration log) get RLS with a deny-all policy for the
   app role and are reached only by core's privileged code.
5. **`SECURITY DEFINER` functions** are escalation paths. Avoid them. If one is unavoidable, it starts by refusing
   the anonymous role, and core reviews it.
6. **A self-test block** at the end of the migration proves the result: it raises if any of the new tables has a
   grant to a public role, or lacks RLS enabled and forced. Without it, "RLS is on" is a claim.
7. **Schemas are not exposed to any HTTP database API.** If you host on a managed Postgres that offers one, keep the
   One schemas out of its exposed list. Access is server-side only.

## 2. Gates that enforce it [SW-11]

- `pnpm db:migrate` (and `pnpm db:check`) lints every migration: a `CREATE TABLE` without `one.harden()` in the same
  file, a grant to a public role, or `SECURITY DEFINER` without the anonymous-role guard fails the run. It then runs
  the hardening self-test across the One schemas.
- `pnpm test:isolation` proves at the database level that the app role bound to workspace A can neither read nor
  write workspace B.
- `pnpm check:modules` (inside `pnpm typecheck`) fails module code that changes database role or session settings,
  touches core tables, or reads another module's schema. RLS is a backstop, not a sandbox: module SQL that reset the
  role would step around it, which is why the module gate exists.

## 3. Rules around migrations

- Migrations belong to the package that owns the tables (`packages/<pkg>/migrations/`). Never edit an applied
  migration; write a new file.
- Apply only your own: `pnpm db:migrate --only <pkg> [--upto <file>]`. A bare run applies every package's pending
  files, including half-written ones that then get frozen by checksum.
- Apply the migration on the dev database together with (or before) the code that reads it. A past failure: code
  reading a new column shipped six minutes before its migration was applied, and every import in another module's
  tests returned a server error.
- Background jobs that must see all of their own workspace's records (for example consent checks) get an explicit
  read scope for that, so a role edit can never make them fail open.

## 4. Evidence in the result handoff

Every result that adds or changes tables carries:

```json
"db_hardening_evidence": {
  "tables_added": ["one_crm.archive_items"],
  "harden_called_for_each": true,
  "grants_to_public_roles": 0,
  "security_definer_functions": [],
  "self_test_block_present": true,
  "migrate_check": "passed",
  "isolation_test": "passed (n/n)",
  "module_gate": "passed"
}
```

A result without it, on a change that adds tables, is sent back.
