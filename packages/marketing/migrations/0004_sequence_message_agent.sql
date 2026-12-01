-- Contract 1.2.1 (W3, owner item A): automation action "Message an agent" on sequences. When someone starts a
-- sequence (its trigger: form, list, deal stage, or added by hand), the chosen agent gets a message filled from that
-- person's record. agent_action = {"agentId": uuid, "message": text} or null; agent_action_by = last editor of the
-- action (confirmations go to them, contract requestedBy). One log row per message, matched to
-- messaging.agent.replied by correlation_id (= the row id).
alter table one_marketing.sequences add column if not exists agent_action jsonb;
alter table one_marketing.sequences add column if not exists agent_action_by uuid;

create table if not exists one_marketing.agent_messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sequence_id uuid not null references one_marketing.sequences(id) on delete cascade,
  enrollment_id uuid references one_marketing.enrollments(id) on delete set null,
  contact_id uuid references one_marketing.contacts(id) on delete set null,
  correlation_id text not null,
  agent_id uuid not null,
  agent_name text not null,
  text text not null,
  requested_by uuid,
  status text not null default 'pending' check (status in ('pending','sent','ai_off','paused','loop_refused','chat_off','failed')),
  status_message text,
  url text,
  reply_status text check (reply_status in ('done','failed','waiting_confirmation')),
  reply_text text,
  reply_url text,
  replied_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, correlation_id),
  unique (enrollment_id)
);
create index if not exists agent_messages_seq on one_marketing.agent_messages (workspace_id, sequence_id, created_at desc);
select one.harden('one_marketing', 'agent_messages');

-- Hardening self-test: RLS forced on every one_marketing table, no anon/authenticated/public grants, no definer functions.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_marketing' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_marketing tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_marketing' and lower(grantee) in ('anon', 'authenticated', 'public')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_marketing';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'one_marketing' and p.prosecdef) then
    raise exception 'SECURITY SELF-TEST FAILED: definer-rights function in one_marketing';
  end if;
end $$;
