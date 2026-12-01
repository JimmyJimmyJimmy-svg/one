-- 0011 (W3 core): tests and checkers may use at most a share
-- (default half) of a workspace's daily AI allowance; the rest is kept for people (the owner's own review).
-- A test run opens a time-limited row in one.ai_test_runs (POST /api/core/dev/test-run, dev tools + CRON_SECRET;
-- Playwright global setup does it for every suite). While one is open, AI calls are recorded as source 'test' and
-- refused once the test share for the UTC day is used. Core-private (table hardening): RLS forced, no grants to one_app.
alter table one.ai_usage add column if not exists source text not null default 'people';
do $$ begin
  alter table one.ai_usage add constraint ai_usage_source check (source in ('people', 'test'));
exception when duplicate_object then null; end $$;
create index if not exists ai_usage_ws_source_at on one.ai_usage (workspace_id, source, at);

create table if not exists one.ai_test_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid references one.workspaces(id) on delete cascade, -- null = every workspace on this server
  label text not null check (length(label) between 1 and 120),
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  check (expires_at > started_at and expires_at <= started_at + interval '4 hours')
);
create index if not exists ai_test_runs_open on one.ai_test_runs (expires_at) where ended_at is null;
select one.harden('one', 'ai_test_runs');
revoke all on one.ai_test_runs from one_app;

-- Self-test (table hardening): neither anon nor one_app can read it.
do $$
begin
  if has_table_privilege('anon', 'one.ai_test_runs', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.ai_test_runs'; end if;
  if has_table_privilege('one_app', 'one.ai_test_runs', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.ai_test_runs'; end if;
end $$;
