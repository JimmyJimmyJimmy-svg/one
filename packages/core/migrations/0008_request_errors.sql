-- 0008 (W2 core): server render/action errors become readable (found in testing: an intermittent RSC
-- refresh failure left only a digest and no log). instrumentation.ts onRequestError writes one row per error;
-- read via POST /api/core/dev/errors (dev tools + CRON_SECRET). Core-private: RLS forced, no grants to
-- one_app/anon/authenticated (privileged access only). Pruned after 14 days by prune().
create table if not exists one.request_errors (
  id bigint generated always as identity primary key,
  workspace_id uuid references one.workspaces(id) on delete cascade,
  digest text,
  path text not null,
  method text,
  route_path text,
  route_type text,
  message text not null,
  stack text,
  origin text,
  at timestamptz not null default now()
);
create index if not exists request_errors_at on one.request_errors (at desc);
select one.harden('one', 'request_errors');
revoke all on one.request_errors from one_app;
