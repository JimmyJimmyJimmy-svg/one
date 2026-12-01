#!/usr/bin/env node
// Tenant-isolation test at the database level (the mechanism behind ctx.db.tx):
// two workspaces, one hardened module table, prove one_app bound to A can neither read nor write B.
// Self-cleaning; uses a throwaway schema one_isotest.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import postgres from "postgres";
import { loadEnv, appUrl } from "./env.mjs";

loadEnv(join(dirname(fileURLToPath(import.meta.url)), ".."));
const sql = postgres(appUrl(), { ssl: process.env.ONE_DB_SSL === "disable" ? false : "require", prepare: false, max: 1, onnotice: () => {} });
const tag = `iso-${Date.now().toString(36)}`;
let wsA, wsB;
// Same binding statement as packages/core/src/db.ts tenantTx (one round trip; role via set_config).
const bound = (ws, fn) => sql.begin(async (tx) => {
  await tx`select set_config('app.workspace_id', ${ws}, true), set_config('app.principal_id', '', true), set_config('role', 'one_app', true)`;
  const [{ u }] = await tx`select current_user as u`;
  assert.equal(u, "one_app", "binding statement switches to one_app");
  return fn(tx);
});
try {
  [{ id: wsA }] = await sql`insert into one.workspaces (slug, name) values (${tag + "-a"}, 'A') returning id`;
  [{ id: wsB }] = await sql`insert into one.workspaces (slug, name) values (${tag + "-b"}, 'B') returning id`;
  await sql.unsafe(`create schema if not exists one_isotest; select one.harden_schema('one_isotest');
    create table if not exists one_isotest.items (id serial primary key, workspace_id uuid not null references one.workspaces(id) on delete cascade, label text);
    select one.harden('one_isotest', 'items');`);
  await sql`insert into one_isotest.items (workspace_id, label) values (${wsA}, 'a1'), (${wsA}, 'a2'), (${wsB}, 'b1')`;

  const seenA = await bound(wsA, (tx) => tx`select label from one_isotest.items order by label`);
  assert.deepEqual(seenA.map((r) => r.label), ["a1", "a2"], "A sees only A rows");
  const seenB = await bound(wsB, (tx) => tx`select label from one_isotest.items`);
  assert.deepEqual(seenB.map((r) => r.label), ["b1"], "B sees only B rows");

  await assert.rejects(bound(wsA, (tx) => tx`insert into one_isotest.items (workspace_id, label) values (${wsB}, 'x')`), /row-level security/, "A cannot insert into B");
  const upd = await bound(wsA, (tx) => tx`update one_isotest.items set label = 'hacked' where workspace_id = ${wsB} returning id`);
  assert.equal(upd.length, 0, "A cannot update B rows");
  const del = await bound(wsA, (tx) => tx`delete from one_isotest.items where label = 'b1' returning id`);
  assert.equal(del.length, 0, "A cannot delete B rows");
  const none = await sql.begin(async (tx) => { await tx`set local role one_app`; return tx`select count(*)::int n from one_isotest.items`; });
  assert.equal(none[0].n, 0, "unbound one_app sees nothing");
  await assert.rejects(bound(wsA, (tx) => tx`select password_hash from one.principals limit 1`), /permission denied/, "one_app cannot read credentials");
  await assert.rejects(bound(wsA, (tx) => tx`select 1 from one.sessions limit 1`), /permission denied/, "one_app cannot read sessions");
  const wsSeen = await bound(wsA, (tx) => tx`select slug from one.workspaces`);
  assert.deepEqual(wsSeen.map((r) => r.slug), [tag + "-a"], "one_app sees only its workspace row");
  await assert.rejects(sql.begin(async (tx) => { await tx`set local role anon`; await tx`select 1 from one_isotest.items`; }), /permission denied/, "anon denied");
  // least privilege on core tables (0002)
  await assert.rejects(bound(wsA, (tx) => tx`update one.roles set permissions = '{*}'`), /permission denied/, "one_app cannot edit roles");
  await assert.rejects(bound(wsA, (tx) => tx`select 1 from one.settings limit 1`), /permission denied/, "one_app cannot read settings");
  await assert.rejects(bound(wsA, (tx) => tx`update one.jobs set status = 'done'`), /permission denied/, "one_app cannot update jobs");
  await assert.rejects(bound(wsA, (tx) => tx`insert into one.events (workspace_id, module_id, type, payload) values (${wsB}, 'x', 'x.y', '{}')`), /row-level security/, "one_app cannot emit into another workspace");
  const ev = await bound(wsA, (tx) => tx`insert into one.events (workspace_id, module_id, type, payload) values (${wsA}, 'x', 'x.y', '{}') returning id`);
  assert.equal(ev.length, 1, "one_app can emit into its own workspace (transactional outbox)");
  console.log("tenant isolation OK: 15/15 assertions");
} finally {
  await sql.unsafe(`drop schema if exists one_isotest cascade`);
  if (wsA) await sql`delete from one.workspaces where id in (${wsA}, ${wsB})`;
  await sql.end();
}
