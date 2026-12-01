-- Security: the signed render time (_ts) on a hosted form is single-use, so one
-- page load cannot be replayed to post many addresses. The submission row keeps a hash of the token it used; a second
-- post with the same token finds it and is refused (unique index = backstop for two posts at once). Column + index only
-- on an existing table: RLS, policies and grants of one_marketing.form_submissions are unchanged (table hardening: no new
-- table, no new grant, no new function).
alter table one_marketing.form_submissions add column if not exists ts_hash text;
create unique index if not exists form_submissions_ts_hash on one_marketing.form_submissions (workspace_id, ts_hash) where ts_hash is not null;
