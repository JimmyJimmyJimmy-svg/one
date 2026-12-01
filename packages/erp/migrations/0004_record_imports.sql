-- Records imported or synced from outside One (contract 1.3.1 ModuleManifest.records: CSV, QuickBooks, Xero, Wave,
-- Stripe). One row per ERP record that an import created or last wrote. Used to:
--   * never email or remind about imported invoices (the customer already got them from the old system);
--   * undo an import: only records the import CREATED may be removed, never records made in One;
--   * show where a record came from.
-- The source's own ids stay with the integrations app (its record links); this table only knows the row key it was sent.
create table if not exists one_erp.record_imports (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_type text not null check (record_type in ('erp.account','erp.customer','erp.supplier','erp.item','erp.invoice','erp.bill','erp.payment')),
  record_id uuid not null,
  provider text not null,
  connection_id uuid,
  source_kind text not null check (source_kind in ('sync','import')),
  source_key text not null,
  created_by_import boolean not null,
  first_imported_at timestamptz not null default now(),
  last_imported_at timestamptz not null default now(),
  primary key (workspace_id, record_type, record_id)
);
create index if not exists record_imports_source on one_erp.record_imports (workspace_id, provider, record_type, source_key);
select one.harden('one_erp', 'record_imports');

-- Dated moves without session settings (module code may not call set_config; scripts/check-modules.mjs): a
-- transaction that wants its moves dated (an import of a three-year history, the demo) writes one row here keyed by
-- its own transaction id and deletes it when done; the move triggers read it. Replaces the one_erp.move_at setting.
create table if not exists one_erp.move_clock (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  txid bigint not null,
  at timestamptz not null,
  primary key (workspace_id, txid)
);
select one.harden('one_erp', 'move_clock');

create or replace function one_erp.move_time() returns timestamptz language sql volatile as $$
  select coalesce((select c.at from one_erp.move_clock c where c.txid = txid_current() limit 1), clock_timestamp())
$$;

-- Security self-test: anon must not read the new table.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    if has_table_privilege('anon', 'one_erp.record_imports', 'select') or has_table_privilege('anon', 'one_erp.move_clock', 'select') then
      raise exception 'SECURITY SELF-TEST FAILED: anon can select one_erp.record_imports or one_erp.move_clock';
    end if;
  end if;
end $$;
