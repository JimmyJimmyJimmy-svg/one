-- Contract 1.2.1: "Message an agent" (automation action) and the AI team page.
-- 1. Each agent gets one private "Automations" conversation (channels.automation_agent_id); one thread per delivery.
-- 2. Agent runs started by an automation: requested_by may be null (nobody answerable: the agent asks and waits),
--    and carry the caller's correlation id, source label and whether messaging.agent.replied was emitted.
alter table one_messaging.channels add column if not exists automation_agent_id uuid;
create unique index if not exists channels_automation_uq on one_messaging.channels (workspace_id, automation_agent_id) where automation_agent_id is not null;

alter table one_messaging.agent_runs alter column requested_by drop not null;
alter table one_messaging.agent_runs add column if not exists correlation_id text;
alter table one_messaging.agent_runs add column if not exists source jsonb;
alter table one_messaging.agent_runs add column if not exists replied_status text;
alter table one_messaging.agent_runs add column if not exists replied_at timestamptz;
alter table one_messaging.agent_runs drop constraint if exists agent_runs_kind_check;
alter table one_messaging.agent_runs add constraint agent_runs_kind_check check (kind in ('reply','automation'));
-- A retried automation call with the same correlation id finds its first delivery instead of posting again.
create unique index if not exists agent_runs_correlation_uq on one_messaging.agent_runs (workspace_id, agent_id, correlation_id) where correlation_id is not null;
-- AI team page: an agent's recent runs.
create index if not exists agent_runs_agent_recent on one_messaging.agent_runs (workspace_id, agent_id, created_at desc);

select one.harden('one_messaging', 'channels');
select one.harden('one_messaging', 'agent_runs');

-- hardening rule: scripts/migrate.mjs runs the hardening lint + anon self-test after applying.
