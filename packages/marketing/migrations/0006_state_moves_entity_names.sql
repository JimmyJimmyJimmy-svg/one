-- Record types named after marketing's entities (contact, send; calendar_item has no entity card), so core's
-- Business health drill-down resolves titles through resolveEntity and integrations' "marketing.contact" matches.
alter table one_marketing.state_moves drop constraint if exists state_moves_record_type_check;
update one_marketing.state_moves set record_type = case record_type
  when 'marketing.subscriber' then 'marketing.contact' when 'marketing.content' then 'marketing.calendar_item'
  when 'marketing.email' then 'marketing.send' else record_type end;
alter table one_marketing.state_moves add constraint state_moves_record_type_check
  check (record_type in ('marketing.contact', 'marketing.calendar_item', 'marketing.send'));

create or replace function one_marketing.log_state_move() returns trigger language plpgsql as $$
declare
  rt text; s_old text; s_new text; o_old uuid; o_new uuid;
begin
  if tg_table_name = 'contacts' then
    rt := 'marketing.contact';
    s_new := new.consent; if tg_op = 'UPDATE' then s_old := old.consent; end if;
  elsif tg_table_name = 'calendar_items' then
    rt := 'marketing.calendar_item';
    s_new := new.status; o_new := coalesce(new.assignee_id, new.created_by);
    if tg_op = 'UPDATE' then s_old := old.status; o_old := coalesce(old.assignee_id, old.created_by); end if;
  else
    rt := 'marketing.send';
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
