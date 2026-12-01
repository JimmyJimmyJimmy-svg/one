-- Contract 1.3.0 (W4): admin "Business health" needs the HISTORY of state moves. CRM stored deal stage moves
-- (stage_history, no owner) and only the current state of tasks and contact lifecycle. One append-only log, written by
-- row triggers, so every code path (pages, API, AI tools, automations, imports, member removal) is covered.
--   crm.deal    = deals.stage_id (stage id as text; core sees stage keys)   + owner changes (both owners known)
--   crm.task    = activities type 'task': open <-> done                       + assignee changes (both known)
--   crm.contact = contacts.lifecycle: lead / prospect / customer / partner / other + owner changes (both known)
-- An owner change with an unknown side (unassigned) is not logged: same state + no handoff would read as a repeat.
-- Imported contacts are not logged on arrival (a 5,000-row import would push real moves out of the health window).
-- No personal data here: ids and state keys only. Same shape as one_marketing.state_moves.
create table if not exists one_crm.record_moves (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_type text not null check (record_type in ('crm.deal', 'crm.task', 'crm.contact')),
  record_id uuid not null,
  from_state text,                                     -- null = the record entered (created)
  to_state text not null,
  owner_from uuid,
  owner_to uuid,
  amount_cents bigint,
  origin text not null default 'app' check (origin in ('app', 'backfill', 'demo')),
  at timestamptz not null default now()
);
create index if not exists record_moves_ws_type_at on one_crm.record_moves (workspace_id, record_type, at desc);
create index if not exists record_moves_record on one_crm.record_moves (workspace_id, record_type, record_id, at desc);
select one.harden('one_crm', 'record_moves');

-- Invoker rights (no definer: hardening rule). The source row already passed the tenant policy, so the log row does too.
-- one_crm.moves_off = 'on' (transaction-local) skips logging: the demo seed writes its dated history itself.
create or replace function one_crm.log_record_move() returns trigger language plpgsql as $$
declare
  rt text; s_old text; s_new text; o_old uuid; o_new uuid; amt bigint; handoff boolean;
begin
  if coalesce(current_setting('one_crm.moves_off', true), '') = 'on' then return null; end if;
  if tg_table_name = 'deals' then
    rt := 'crm.deal'; s_new := new.stage_id::text; o_new := new.owner_id; amt := new.amount_cents;
    if tg_op = 'UPDATE' then s_old := old.stage_id::text; o_old := old.owner_id; end if;
  elsif tg_table_name = 'activities' then
    if new.type <> 'task' then return null; end if;
    rt := 'crm.task'; s_new := case when new.completed_at is null then 'open' else 'done' end; o_new := new.assignee_id;
    if tg_op = 'UPDATE' then s_old := case when old.completed_at is null then 'open' else 'done' end; o_old := old.assignee_id; end if;
  else
    rt := 'crm.contact'; s_new := new.lifecycle; o_new := new.owner_id;
    if tg_op = 'UPDATE' then s_old := old.lifecycle; o_old := old.owner_id; end if;
  end if;
  if tg_op = 'INSERT' then
    if rt = 'crm.contact' and new.source = 'import' then return null; end if;
    insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_from, owner_to, amount_cents, at)
    values (new.workspace_id, rt, new.id, null, s_new, null, o_new, amt, coalesce(new.created_at, now()));
    return null;
  end if;
  if new.deleted_at is not null then return null; end if;
  handoff := o_old is not null and o_new is not null and o_old <> o_new;
  if s_old is distinct from s_new or handoff then
    insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_from, owner_to, amount_cents)
    values (new.workspace_id, rt, new.id, s_old, s_new, case when handoff then o_old else o_new end, o_new, amt);
  end if;
  return null;
end $$;
revoke all on function one_crm.log_record_move() from public;

drop trigger if exists deals_record_move on one_crm.deals;
create trigger deals_record_move after insert or update of stage_id, owner_id on one_crm.deals
  for each row execute function one_crm.log_record_move();
drop trigger if exists tasks_record_move on one_crm.activities;
create trigger tasks_record_move after insert or update of completed_at, assignee_id on one_crm.activities
  for each row execute function one_crm.log_record_move();
drop trigger if exists contacts_record_move on one_crm.contacts;
create trigger contacts_record_move after insert or update of lifecycle, owner_id on one_crm.contacts
  for each row execute function one_crm.log_record_move();

-- History that existed before this log (origin 'backfill'): deal stage moves from stage_history (owner unknown then),
-- tasks entered at creation and done at completed_at, contacts entered at creation straight into today's lifecycle.
insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, amount_cents, origin, at)
select h.workspace_id, 'crm.deal', h.deal_id, h.from_stage_id::text, h.to_stage_id::text, d.amount_cents, 'backfill', h.changed_at
  from one_crm.stage_history h join one_crm.deals d on d.id = h.deal_id
 where not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.deal' and m.record_id = h.deal_id);
insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, origin, at)
select a.workspace_id, 'crm.task', a.id, null, 'open', a.assignee_id, 'backfill', a.created_at from one_crm.activities a
 where a.type = 'task' and not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.task' and m.record_id = a.id);
insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_from, owner_to, origin, at)
select a.workspace_id, 'crm.task', a.id, 'open', 'done', a.assignee_id, a.assignee_id, 'backfill', greatest(a.completed_at, a.created_at) from one_crm.activities a
 where a.type = 'task' and a.completed_at is not null
   and not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.task' and m.record_id = a.id and m.to_state = 'done');
insert into one_crm.record_moves (workspace_id, record_type, record_id, from_state, to_state, owner_to, origin, at)
select c.workspace_id, 'crm.contact', c.id, null, c.lifecycle, c.owner_id, 'backfill', c.created_at from one_crm.contacts c
 where c.source <> 'import' and not exists (select 1 from one_crm.record_moves m where m.record_type = 'crm.contact' and m.record_id = c.id);

-- Hardening self-test (same as 0007): RLS forced on every one_crm table, no anon/authenticated/public grants, no definer functions.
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
