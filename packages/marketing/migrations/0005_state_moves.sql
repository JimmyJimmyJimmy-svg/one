-- Contract 1.3.0 (W4): admin "Business health" needs the HISTORY of state moves, and marketing only stored current
-- state. One append-only log, written by row triggers on the three record types we report, so every code path
-- (pages, API, AI tools, cron sends, inbound CRM/email events, imports) is covered without touching each one.
--   marketing.subscriber = contacts.consent        pending -> subscribed | unsubscribed | bounced | complained
--   marketing.content    = calendar_items.status   planned -> ready -> done | skipped   (+ owner changes)
--   marketing.email      = email_sends.status      draft -> scheduled -> sending -> sent | cancelled
-- No personal data here: ids and state keys only (contact deletion leaves the anonymous history).
create table if not exists one_marketing.state_moves (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_type text not null check (record_type in ('marketing.subscriber', 'marketing.content', 'marketing.email')),
  record_id uuid not null,
  from_state text,                                     -- null = the record entered (created / imported)
  to_state text not null,
  owner_from uuid,
  owner_to uuid,
  at timestamptz not null default now()
);
create index if not exists state_moves_ws_at on one_marketing.state_moves (workspace_id, at desc);
create index if not exists state_moves_record on one_marketing.state_moves (workspace_id, record_type, record_id, at desc);
select one.harden('one_marketing', 'state_moves');

-- Invoker rights (no definer: hardening rule). The source row already passed the tenant policy, so the log row does too.
create or replace function one_marketing.log_state_move() returns trigger language plpgsql as $$
declare
  rt text; s_old text; s_new text; o_old uuid; o_new uuid;
begin
  if tg_table_name = 'contacts' then
    rt := 'marketing.subscriber';
    s_new := new.consent; if tg_op = 'UPDATE' then s_old := old.consent; end if;
  elsif tg_table_name = 'calendar_items' then
    rt := 'marketing.content';
    s_new := new.status; o_new := coalesce(new.assignee_id, new.created_by);
    if tg_op = 'UPDATE' then s_old := old.status; o_old := coalesce(old.assignee_id, old.created_by); end if;
  else
    rt := 'marketing.email';
    s_new := new.status; o_new := new.created_by;
    if tg_op = 'UPDATE' then s_old := old.status; o_old := old.created_by; end if;
  end if;
  if tg_op = 'INSERT' then
    insert into one_marketing.state_moves (workspace_id, record_type, record_id, from_state, to_state, owner_from, owner_to)
    values (new.workspace_id, rt, new.id, null, s_new, null, o_new);
  elsif s_old is distinct from s_new or o_old is distinct from o_new then
    insert into one_marketing.state_moves (workspace_id, record_type, record_id, from_state, to_state, owner_from, owner_to)
    values (new.workspace_id, rt, new.id, s_old, s_new, o_old, o_new);
  end if;
  return null;
end $$;
revoke all on function one_marketing.log_state_move() from public;

drop trigger if exists contacts_state_move on one_marketing.contacts;
create trigger contacts_state_move after insert or update of consent on one_marketing.contacts
  for each row execute function one_marketing.log_state_move();
drop trigger if exists calendar_state_move on one_marketing.calendar_items;
create trigger calendar_state_move after insert or update of status, assignee_id, created_by on one_marketing.calendar_items
  for each row execute function one_marketing.log_state_move();
drop trigger if exists sends_state_move on one_marketing.email_sends;
create trigger sends_state_move after insert or update of status, created_by on one_marketing.email_sends
  for each row execute function one_marketing.log_state_move();

-- Records that existed before this log: one "entered" move at creation, straight into today's state (the steps in
-- between were never stored; the health view sees them as arrivals, not as invented history).
insert into one_marketing.state_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, at)
select c.workspace_id, 'marketing.subscriber', c.id, null, c.consent, null, c.created_at from one_marketing.contacts c
 where not exists (select 1 from one_marketing.state_moves m where m.record_type = 'marketing.subscriber' and m.record_id = c.id);
insert into one_marketing.state_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, at)
select k.workspace_id, 'marketing.content', k.id, null, k.status, coalesce(k.assignee_id, k.created_by), k.created_at from one_marketing.calendar_items k
 where not exists (select 1 from one_marketing.state_moves m where m.record_type = 'marketing.content' and m.record_id = k.id);
insert into one_marketing.state_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, at)
select s.workspace_id, 'marketing.email', s.id, null, s.status, s.created_by, s.created_at from one_marketing.email_sends s
 where not exists (select 1 from one_marketing.state_moves m where m.record_type = 'marketing.email' and m.record_id = s.id);

-- Hardening self-test (same as 0002): RLS forced everywhere, no anon/authenticated/public grants, no definer functions.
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
