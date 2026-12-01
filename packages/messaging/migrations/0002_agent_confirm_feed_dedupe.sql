-- Agent runs: 'confirmed' state so an approval is claimed exactly once.
alter table one_messaging.agent_runs drop constraint if exists agent_runs_status_check;
alter table one_messaging.agent_runs add constraint agent_runs_status_check
  check (status in ('queued','running','done','failed','awaiting_confirmation','confirmed'));
-- Feed delivery dedupe is per channel (a failure in one channel must not drop the others on redelivery).
alter table one_messaging.processed_events add column if not exists channel_id uuid;
alter table one_messaging.processed_events drop constraint if exists processed_events_pkey;
create unique index if not exists processed_events_uq on one_messaging.processed_events (workspace_id, event_id, sub_id, coalesce(channel_id, '00000000-0000-0000-0000-000000000000'::uuid));
select one.harden('one_messaging', 'agent_runs');
select one.harden('one_messaging', 'processed_events');
