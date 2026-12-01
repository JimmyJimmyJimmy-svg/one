-- Import takeovers: when an import gives One's untouched starting account the
-- source's name, the marker keeps what was there before and what the import wrote, so undoing the import puts the
-- starting name back only while the account still carries the import's name. Null = no takeover.
alter table one_erp.record_imports add column if not exists replaced jsonb;

-- Security self-test: no new tables; record_imports stays closed to anon.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    if has_table_privilege('anon', 'one_erp.record_imports', 'select') then
      raise exception 'SECURITY SELF-TEST FAILED: anon can select one_erp.record_imports';
    end if;
  end if;
end $$;
