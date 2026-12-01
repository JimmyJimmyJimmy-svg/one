-- integrations 0008: an upload is parsed once. The parsed rows are kept as a
-- private file (parsed_file_id, removed when the import finishes) and the last preview is kept on the row (session),
-- so opening or changing an import no longer re-reads the CSV or workbook. Rows without them fall back to the upload.
alter table one_integrations.imports add column if not exists parsed_file_id uuid;
alter table one_integrations.imports add column if not exists session jsonb;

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
