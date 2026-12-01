-- Contract 1.2.1 (W3): automation action "Message an agent". requestedBy = the automation's last editor, so
-- confirmations go to a person; one row per message sent, matched to messaging.agent.replied by correlation_id.
alter table one_crm.automations add column if not exists updated_by uuid;
update one_crm.automations set updated_by = created_by where updated_by is null;

create table if not exists one_crm.automation_agent_messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  run_id uuid not null references one_crm.automation_runs(id) on delete cascade,
  automation_id uuid not null references one_crm.automations(id) on delete cascade,
  -- run id for the first message of a run, "<run id>:<n>" for later ones (one reply per message).
  correlation_id text not null,
  agent_id uuid not null,
  agent_name text not null,
  text text not null,
  status text not null default 'pending' check (status in ('pending','sent','ai_off','paused','loop_refused','chat_off','failed')),
  status_message text,
  url text,
  reply_status text check (reply_status in ('done','failed','waiting_confirmation')),
  reply_text text,
  reply_url text,
  replied_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, correlation_id)
);
create index if not exists automation_agent_messages_run on one_crm.automation_agent_messages (workspace_id, run_id);
select one.harden('one_crm', 'automation_agent_messages');

-- Hardening self-test (same as 0005): RLS forced on every one_crm table, no anon/authenticated/public grants, no definer functions.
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
