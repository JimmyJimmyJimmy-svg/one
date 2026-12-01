-- integrations 0006 (2026-11-29, check A B1 round 3): a link remembers that a person changed its record in One
-- after this connection last wrote it, even when a later write of ours (a payment applied, a source change) bumps the
-- link time. Disconnect-with-removal keeps flagged records.
alter table one_integrations.record_links add column if not exists edited_in_one boolean not null default false;

-- Security self-test (same rule as 0001): RLS forced and no anon/authenticated/public grants on every table.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_integrations' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_integrations tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants where table_schema = 'one_integrations' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_integrations';
  end if;
end $$;
