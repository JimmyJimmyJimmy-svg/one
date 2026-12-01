-- 0006 (W1 core 2): the AI gate's per-workspace daily cap sums today's ai_usage rows on every call.
create index if not exists ai_usage_ws_at on one.ai_usage (workspace_id, at);
