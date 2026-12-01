-- Fix 0008 (2026-11-28): the insert branch read new.source on deals/activities rows (no such field), so every
-- deal and task insert failed. Same function, the contacts-only check nested.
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
    -- Nested: plpgsql does not short-circuit, and new.source exists only on contacts.
    if rt = 'crm.contact' then
      if new.source = 'import' then return null; end if;
    end if;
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
