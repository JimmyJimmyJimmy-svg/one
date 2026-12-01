-- Imported records, part 2:
--   * tax rates become an import/sync record type (erp.tax_rate): QuickBooks tax codes and Xero tax rates sync into
--     one_erp.tax_rates, so imported invoice lines can name their rate and One computes the same tax;
--   * tax_rates and accounts get updated_at (kept by a trigger, whoever writes), so renames and rate changes show in
--     incremental exports (record list updatedSince). No new tables.

alter table one_erp.record_imports drop constraint if exists record_imports_record_type_check;
alter table one_erp.record_imports add constraint record_imports_record_type_check
  check (record_type in ('erp.account','erp.tax_rate','erp.customer','erp.supplier','erp.item','erp.invoice','erp.bill','erp.payment'));

-- updated_at: added and backfilled once (their last known change, not the migration time, so exports do not resend
-- everything); a re-run leaves existing values alone
do $$
declare t text;
begin
  foreach t in array array['tax_rates', 'accounts'] loop
    if not exists (select 1 from information_schema.columns where table_schema = 'one_erp' and table_name = t and column_name = 'updated_at') then
      execute format('alter table one_erp.%I add column updated_at timestamptz not null default now()', t);
      execute format('update one_erp.%I set updated_at = greatest(created_at, coalesce(archived_at, created_at))', t);
    end if;
  end loop;
end $$;

create or replace function one_erp.touch_updated_at() returns trigger language plpgsql as $$
begin
  if row(new.*) is distinct from row(old.*) then new.updated_at := clock_timestamp(); end if;
  return new;
end $$;

drop trigger if exists tax_rates_touch on one_erp.tax_rates;
create trigger tax_rates_touch before update on one_erp.tax_rates for each row execute function one_erp.touch_updated_at();
drop trigger if exists accounts_touch on one_erp.accounts;
create trigger accounts_touch before update on one_erp.accounts for each row execute function one_erp.touch_updated_at();

-- Security self-test: no new tables; the touched tables stay closed to anon.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    if has_table_privilege('anon', 'one_erp.tax_rates', 'select') or has_table_privilege('anon', 'one_erp.accounts', 'select') then
      raise exception 'SECURITY SELF-TEST FAILED: anon can select one_erp.tax_rates or one_erp.accounts';
    end if;
  end if;
end $$;
