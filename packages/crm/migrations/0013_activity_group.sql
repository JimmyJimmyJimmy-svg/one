-- crm.activity (W5, 2026-11-29): meetings and emails synced from a calendar / mailbox are stored once per matching
-- contact; the copies share meta->>'group' (= the first copy's id, the id integrations links to). Later syncs and
-- removals find the copies by it. Index only: no new table, no new data; activities stays hardened (0001/0002).
create index if not exists activities_ws_group on one_crm.activities (workspace_id, (meta->>'group')) where meta->>'group' is not null;
