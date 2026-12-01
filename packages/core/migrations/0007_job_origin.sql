-- 0007 (W1 core 3): staging and local dev servers share one database. A job is now stamped with the app URL of the
-- server that enqueued it (origin) and only that server claims it, so staging's cron never runs a local test
-- workspace's job with staging links and secret (found in cross-module testing). NULL = legacy, any server.
alter table one.jobs add column if not exists origin text;
create index if not exists jobs_origin_due on one.jobs (origin, status, run_at);
