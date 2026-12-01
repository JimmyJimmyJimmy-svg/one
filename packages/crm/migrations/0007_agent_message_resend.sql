-- W3 checker (message_agent): a delivery that was recorded but not handed to Chat (process stopped between the run's
-- commit and the call) is re-sent when the event is delivered again; keep what the call needs on the row.
alter table one_crm.automation_agent_messages add column if not exists requested_by uuid;
alter table one_crm.automation_agent_messages add column if not exists card jsonb;
create index if not exists automation_agent_messages_pending on one_crm.automation_agent_messages (workspace_id, automation_id) where status = 'pending';

-- Hardening self-test (same as 0006): RLS forced on every one_crm table, no anon/authenticated/public grants, no definer functions.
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
