-- Agent runs: when the job claimed it, so a run left 'running' by a dead worker can be claimed again and still report back.
alter table one_messaging.agent_runs add column if not exists claimed_at timestamptz;
select one.harden('one_messaging', 'agent_runs');
-- hardening rule: scripts/migrate.mjs runs the hardening lint + anon self-test after applying.
