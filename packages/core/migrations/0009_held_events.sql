-- 0009 (W2 core, contract v1.1): events addressed to an app that is turned OFF are kept instead of dropped
-- (product policy). A delivery job for an off app gets status 'held'.
-- When the app is turned back on, held deliveries from the last 90 days run with event.replayed = true; older ones
-- are deleted by prune(). Apps that were never turned on in a workspace do not collect events.
-- No new table: one.jobs is already hardened (RLS forced, tenant isolation; 0001/0002).
alter table one.jobs drop constraint if exists jobs_status_check;
alter table one.jobs add constraint jobs_status_check check (status in ('pending','running','done','failed','cancelled','held'));
create index if not exists jobs_held on one.jobs (workspace_id, module_id) where status = 'held';
