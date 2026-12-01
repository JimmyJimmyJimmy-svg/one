-- Telegram connect links use a random single-use token (>=128 bits) via ctx.integrations.telegram.startLink (CONTRACT v1);
-- signed tokens exceeded Telegram's 64-char start payload. Column on an existing hardened table: no new table, no grants.
alter table one_crm.contacts add column if not exists telegram_link_token text;
create unique index if not exists contacts_telegram_link_token_uq on one_crm.contacts (workspace_id, telegram_link_token) where telegram_link_token is not null;

-- Hardening self-test, tightened (checker L2): PUBLIC reported in upper case; no definer-rights functions (prosecdef) in one_crm.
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
