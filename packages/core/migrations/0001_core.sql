-- One core schema v0. Applied by scripts/migrate.mjs as the database owner.
-- Hardening rule: every table has RLS enabled, a policy, no anon/authenticated grants; checked by the runner.

create schema if not exists one;
revoke all on schema one from public, anon, authenticated;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'one_app') then
    create role one_app nologin noinherit nobypassrls;
  end if;
end $$;
grant one_app to postgres with set true, inherit false;
grant usage on schema one to one_app;

create or replace function one.current_workspace_id() returns uuid language sql stable as
$$ select nullif(current_setting('app.workspace_id', true), '')::uuid $$;
create or replace function one.current_principal_id() returns uuid language sql stable as
$$ select nullif(current_setting('app.principal_id', true), '')::uuid $$;
revoke all on function one.current_workspace_id() from public, anon, authenticated;
revoke all on function one.current_principal_id() from public, anon, authenticated;
grant execute on function one.current_workspace_id(), one.current_principal_id() to one_app;

-- Hardening helper for tenant tables (core and modules): RLS on + forced, tenant policy, no anon/authenticated,
-- grant DML to one_app. Usage in a migration: select one.harden('one_crm', 'deals');
create or replace function one.harden(p_schema text, p_table text) returns void language plpgsql as $$
begin
  execute format('alter table %I.%I enable row level security', p_schema, p_table);
  execute format('alter table %I.%I force row level security', p_schema, p_table);
  execute format('drop policy if exists tenant_isolation on %I.%I', p_schema, p_table);
  execute format('create policy tenant_isolation on %I.%I to one_app using (workspace_id = one.current_workspace_id()) with check (workspace_id = one.current_workspace_id())', p_schema, p_table);
  execute format('revoke all on %I.%I from public, anon, authenticated', p_schema, p_table);
  execute format('grant select, insert, update, delete on %I.%I to one_app', p_schema, p_table);
end $$;
-- Same for a module schema itself.
create or replace function one.harden_schema(p_schema text) returns void language plpgsql as $$
begin
  execute format('revoke all on schema %I from public, anon, authenticated', p_schema);
  execute format('grant usage on schema %I to one_app', p_schema);
  execute format('alter default privileges in schema %I revoke all on tables from public, anon, authenticated', p_schema);
  execute format('alter default privileges in schema %I grant usage, select on sequences to one_app', p_schema);
end $$;
revoke all on function one.harden(text, text), one.harden_schema(text) from public, anon, authenticated, one_app;
select one.harden_schema('one');

create table if not exists one.schema_migrations (
  module text not null, name text not null, sha256 text not null, applied_at timestamptz not null default now(),
  primary key (module, name)
);
alter table one.schema_migrations enable row level security;
alter table one.schema_migrations force row level security;
drop policy if exists deny_all on one.schema_migrations;
create policy deny_all on one.schema_migrations to one_app using (false);
revoke all on one.schema_migrations from public, anon, authenticated;

-- Principals: users (global) and agents (workspace-bound).
create table if not exists one.principals (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('user','agent')),
  name text not null,
  email text,
  password_hash text,
  avatar_url text,
  email_verified_at timestamptz,
  workspace_id uuid,             -- agents only
  created_by uuid,               -- agents only
  description text not null default '',
  is_platform_admin boolean not null default false,
  created_at timestamptz not null default now(),
  check ((kind = 'user' and email is not null) or (kind = 'agent' and workspace_id is not null))
);
create unique index if not exists principals_email_uq on one.principals (lower(email)) where kind = 'user';

create table if not exists one.workspaces (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name text not null,
  plan text not null default 'free' check (plan in ('free','pro')),
  ai_enabled boolean not null default false,    -- platform-admin override; AI gate = plan='pro' or ai_enabled
  created_by uuid references one.principals(id),
  created_at timestamptz not null default now()
);
alter table one.principals drop constraint if exists principals_workspace_fk;
alter table one.principals add constraint principals_workspace_fk foreign key (workspace_id) references one.workspaces(id) on delete cascade;

create table if not exists one.sessions (
  id uuid primary key default gen_random_uuid(),
  principal_id uuid not null references one.principals(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  user_agent text,
  created_at timestamptz not null default now()
);
create table if not exists one.magic_links (
  token_hash text primary key,
  email text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists one.agent_tokens (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  agent_id uuid not null references one.principals(id) on delete cascade,
  name text not null default 'default',
  token_hash text not null unique,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists one.roles (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  built_in boolean not null default false,
  permissions text[] not null default '{}',
  primary key (workspace_id, id)
);
create table if not exists one.memberships (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  principal_id uuid not null references one.principals(id) on delete cascade,
  role_id text not null,
  joined_at timestamptz not null default now(),
  primary key (workspace_id, principal_id),
  foreign key (workspace_id, role_id) references one.roles(workspace_id, id)
);
create table if not exists one.invites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  email text not null,
  role_id text not null,
  token_hash text not null unique,
  invited_by uuid references one.principals(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists one.workspace_modules (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  active boolean not null default true,
  changed_at timestamptz not null default now(),
  primary key (workspace_id, module_id)
);
create table if not exists one.settings (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  key text not null,
  value jsonb,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, module_id, key)
);
create table if not exists one.audit_log (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  actor_id uuid,
  module_id text not null,
  action text not null,
  target_type text,
  target_id text,
  data jsonb,
  at timestamptz not null default now()
);
create index if not exists audit_ws_at on one.audit_log (workspace_id, at desc);
create table if not exists one.events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  type text not null,
  actor_id uuid,
  payload jsonb not null,
  occurred_at timestamptz not null default now()
);
create index if not exists events_ws_at on one.events (workspace_id, occurred_at desc);
create table if not exists one.jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  name text not null,
  payload jsonb not null default '{}',
  dedupe_key text,
  status text not null default 'pending' check (status in ('pending','running','done','failed','cancelled')),
  run_at timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 5,
  last_error text,
  locked_at timestamptz,
  actor_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists jobs_due on one.jobs (status, run_at);
create unique index if not exists jobs_dedupe on one.jobs (workspace_id, name, dedupe_key) where dedupe_key is not null and status = 'pending';
create table if not exists one.cron_runs (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  job_name text not null,
  last_slot timestamptz not null,
  primary key (workspace_id, job_name)
);
create table if not exists one.notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  recipient_id uuid not null references one.principals(id) on delete cascade,
  module_id text not null,
  kind text not null,
  title text not null,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notif_recipient on one.notifications (workspace_id, recipient_id, created_at desc);
create table if not exists one.notification_prefs (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  principal_id uuid not null references one.principals(id) on delete cascade,
  kind text not null,
  channels text[] not null,
  primary key (workspace_id, principal_id, kind)
);
create table if not exists one.realtime_log (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel text not null,
  data jsonb,
  at timestamptz not null default now()
);
create index if not exists realtime_ws_id on one.realtime_log (workspace_id, id);
create table if not exists one.files (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  name text not null,
  content_type text not null,
  size int not null,
  data bytea not null,
  created_by uuid,
  created_at timestamptz not null default now()
);
create table if not exists one.search_documents (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  type text not null,
  doc_id text not null,
  title text not null,
  body text not null default '',
  url text not null,
  permission text not null,
  tsv tsvector generated always as (setweight(to_tsvector('simple', coalesce(title,'')), 'A') || setweight(to_tsvector('simple', coalesce(body,'')), 'B')) stored,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, module_id, type, doc_id)
);
create index if not exists search_tsv on one.search_documents using gin (tsv);
create table if not exists one.ai_usage (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  principal_id uuid,
  module_id text not null,
  feature text not null,
  model text not null,
  input_tokens int not null,
  output_tokens int not null,
  at timestamptz not null default now()
);
create table if not exists one.outbox (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid references one.workspaces(id) on delete cascade,
  channel text not null check (channel in ('email','sms','telegram')),
  recipient text not null,
  subject text,
  body text not null,
  status text not null check (status in ('sent','suppressed','failed')),
  provider_id text,
  error text,
  at timestamptz not null default now()
);

-- Harden. Tenant tables get the standard tenant policy (one_app sees only its workspace).
select one.harden('one', t) from unnest(array[
  'roles','memberships','invites','workspace_modules','settings','audit_log','events','jobs','cron_runs',
  'notifications','notification_prefs','realtime_log','files','search_documents','ai_usage','agent_tokens'
]) as t;

-- outbox: workspace_id nullable (system mail) -> custom policy.
alter table one.outbox enable row level security;
alter table one.outbox force row level security;
drop policy if exists tenant_isolation on one.outbox;
create policy tenant_isolation on one.outbox to one_app using (workspace_id = one.current_workspace_id()) with check (workspace_id = one.current_workspace_id());
revoke all on one.outbox from public, anon, authenticated;
grant select, insert on one.outbox to one_app;

-- workspaces: one_app can read only the bound workspace, never write.
alter table one.workspaces enable row level security;
alter table one.workspaces force row level security;
drop policy if exists tenant_read on one.workspaces;
create policy tenant_read on one.workspaces for select to one_app using (id = one.current_workspace_id());
revoke all on one.workspaces from public, anon, authenticated;
grant select on one.workspaces to one_app;

-- principals: one_app can read members of the bound workspace (names for pickers); never credentials.
alter table one.principals enable row level security;
alter table one.principals force row level security;
drop policy if exists member_read on one.principals;
create policy member_read on one.principals for select to one_app using (
  exists (select 1 from one.memberships m where m.principal_id = principals.id and m.workspace_id = one.current_workspace_id()));
revoke all on one.principals from public, anon, authenticated;
grant select (id, kind, name, email, avatar_url, workspace_id, description, created_at) on one.principals to one_app;

-- credential tables: owner-only (core's privileged connection). one_app has no grant at all.
do $$ declare t text; begin
  foreach t in array array['sessions','magic_links'] loop
    execute format('alter table one.%I enable row level security', t);
    execute format('alter table one.%I force row level security', t);
    execute format('drop policy if exists deny_all on one.%I', t);
    execute format('create policy deny_all on one.%I to one_app using (false)', t);
    execute format('revoke all on one.%I from public, anon, authenticated, one_app', t);
  end loop;
end $$;
revoke all on one.agent_tokens from one_app;
