-- Hardening self-test for every one_crm table (0001 hardened them via one.harden; this asserts it stays true).
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_crm' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_crm tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_crm' and grantee in ('anon', 'authenticated', 'public')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_crm';
  end if;
end $$;
