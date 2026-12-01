-- 0005 (W1 checker fixes): webhook receipts record completion, so a run killed mid-way is retried (at-least-once),
-- plus a stricter hardening self-test for the 0004 tables (case-insensitive grantees, RLS enabled AND forced).
alter table one.webhook_receipts add column if not exists done boolean not null default true;
alter table one.webhook_receipts alter column done set default false;

do $$ begin
  if exists (select 1 from information_schema.role_table_grants
             where table_schema = 'one' and table_name in ('inbound_addresses','payment_links','webhook_receipts')
               and lower(grantee) in ('anon','authenticated','public','one_app')) then
    raise exception 'SECURITY SELF-TEST FAILED: grants on core-private tables';
  end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'one' and c.relname in ('inbound_addresses','payment_links','webhook_receipts')
               and not (c.relrowsecurity and c.relforcerowsecurity)) then
    raise exception 'SECURITY SELF-TEST FAILED: RLS not enabled+forced on a core-private table';
  end if;
end $$;
