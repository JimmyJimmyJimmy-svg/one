-- W2 checker: invoice status from Operations shows back on the deal (columns on an existing hardened table).
alter table one_crm.deals add column if not exists invoice_id uuid;
alter table one_crm.deals add column if not exists invoice_number text;
alter table one_crm.deals add column if not exists invoice_status text check (invoice_status in ('draft','issued','paid','overdue','voided'));
alter table one_crm.deals add column if not exists invoice_updated_at timestamptz;

-- W2 adjudication (app switched off): items that arrived while CRM was off. Data-capture events are applied on
-- re-enable and listed here; automatic actions are not replayed. reviewed_at = someone looked at the list.
create table if not exists one_crm.offline_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  event_id text not null,
  event_type text not null,
  summary text not null,
  contact_id uuid references one_crm.contacts(id) on delete set null,
  deal_id uuid references one_crm.deals(id) on delete set null,
  skipped_actions boolean not null default false,
  arrived_at timestamptz not null,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  unique (workspace_id, event_id)
);
create index if not exists offline_items_ws_open on one_crm.offline_items (workspace_id, created_at desc) where reviewed_at is null;
select one.harden('one_crm', 'offline_items');

-- Hardening self-test (same as 0003): RLS forced on every one_crm table, no anon/authenticated/public grants, no definer functions.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_crm' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_crm tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_crm' and lower(grantee) in ('anon', 'authenticated', 'public')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_crm';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'one_crm' and p.prosecdef) then
    raise exception 'SECURITY SELF-TEST FAILED: definer-rights function in one_crm';
  end if;
end $$;
