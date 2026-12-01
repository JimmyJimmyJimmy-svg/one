-- Contract 1.3.0 flows: Business health replays public-channel questions by time across the workspace.
-- Index only (no new table; hardening rule hardening of one_messaging.messages is unchanged).
create index if not exists messages_ws_user_created on one_messaging.messages (workspace_id, created_at)
  where kind = 'user' and deleted_at is null;
select one.harden('one_messaging', 'messages');
