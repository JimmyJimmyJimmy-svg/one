-- integrations 0005 (2026-11-29, check A M2): a receiving address keeps the list-level choices its record type
-- asks for (importOptions, e.g. Marketing's email permission for the list), like a file import or a sync stream does.
alter table one_integrations.inbound_hooks add column if not exists options jsonb not null default '{}'::jsonb;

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
