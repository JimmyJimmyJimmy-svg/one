-- 0013 (contract 1.3.0/1.3.1, W5): credential vault for integrations (ctx.connections) + OAuth2/PKCE states, and the
-- import/sync source marker on events (OneEvent.source). Core-private (table hardening): RLS forced, no grants to one_app or
-- anon; only core's privileged server code reads these tables, always filtered by workspace_id AND module_id.
create table if not exists one.connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null check (length(module_id) between 1 and 40),
  provider text not null check (length(provider) between 1 and 64),
  label text not null check (length(label) between 1 and 120),
  auth_kind text not null check (auth_kind in ('api_key', 'basic', 'oauth2', 'oauth_app', 'webhook_secret', 'none')),
  status text not null default 'connected' check (status in ('connected', 'needs_attention', 'paused', 'disconnected')),
  status_reason text check (length(status_reason) <= 500),
  meta jsonb not null default '{}'::jsonb,
  allowed_hosts text[] not null default '{}',
  -- AES-256-GCM (crypto.ts encryptSecret) of a JSON object; null after remove(). Never selected into logs.
  secret_enc text,
  secret_keys text[] not null default '{}',
  -- OAuth2 refresh settings (non-secret): tokenUrl, tokenAuth, app, scopes.
  oauth jsonb,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references one.principals(id) on delete set null,
  updated_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists connections_ws_module on one.connections (workspace_id, module_id, provider);
select one.harden('one', 'connections');
revoke all on one.connections from one_app;

create table if not exists one.oauth_states (
  -- sha256 of the state value sent to the provider (the value itself is never stored).
  state_hash text primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  principal_id uuid not null references one.principals(id) on delete cascade,
  input jsonb not null,
  verifier_enc text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes'
);
create index if not exists oauth_states_expires on one.oauth_states (expires_at);
select one.harden('one', 'oauth_states');
revoke all on one.oauth_states from one_app;

alter table one.events add column if not exists source jsonb;

-- Self-test (table hardening): neither anon nor one_app can read the vault tables.
do $$
begin
  if has_table_privilege('anon', 'one.connections', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.connections'; end if;
  if has_table_privilege('one_app', 'one.connections', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.connections'; end if;
  if has_table_privilege('anon', 'one.oauth_states', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.oauth_states'; end if;
  if has_table_privilege('one_app', 'one.oauth_states', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.oauth_states'; end if;
end $$;
