-- Checker 2026-11-28 (independent review): per-type reads (transitions capped per record type) need (workspace, type, at).
create index if not exists state_moves_ws_type_at on one_marketing.state_moves (workspace_id, record_type, at desc);
-- 0005 dated the backfilled "entered" move at created_at. For records that moved since creation, that made an item
-- marked ready yesterday look stalled for weeks. Records whose only move is the backfill get updated_at instead (the
-- last time the row changed is the best known time it reached today's state).
update one_marketing.state_moves m set at = greatest(m.at, x.updated_at)
  from (
    select 'marketing.contact' as rt, id, updated_at from one_marketing.contacts
    union all select 'marketing.calendar_item', id, updated_at from one_marketing.calendar_items
    union all select 'marketing.send', id, updated_at from one_marketing.email_sends
  ) x
 where m.record_type = x.rt and m.record_id = x.id and m.from_state is null
   and not exists (select 1 from one_marketing.state_moves y where y.record_type = m.record_type and y.record_id = m.record_id and y.id <> m.id)
   and m.to_state not in ('pending', 'planned', 'draft');
