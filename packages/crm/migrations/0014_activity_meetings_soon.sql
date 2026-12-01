-- Home "Needs your attention" (2026-11-29): meetings starting in the next 24 h (server/health.ts attention()).
-- Index only: no new table, no new data; activities stays hardened (0001/0002).
create index if not exists activities_ws_meetings on one_crm.activities (workspace_id, occurred_at)
  where type = 'meeting' and deleted_at is null;
