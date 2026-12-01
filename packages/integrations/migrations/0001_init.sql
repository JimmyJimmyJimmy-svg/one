-- @one/integrations v0 schema (contract 1.3.0). Applied by scripts/migrate.mjs with the other module migrations.
-- Every table: workspace_id tenant column (FK one.workspaces, cascade) + one.harden
-- (RLS forced, tenant policy, no anon/authenticated/public grants) + self-test block at the end.
-- Credentials are NOT stored here: connection secrets live in core's vault (ctx.connections). connection_id
-- columns hold the vault id without FK (core schema is off-limits to modules).
create schema if not exists one_integrations;
select one.harden_schema('one_integrations');

-- One stream per (connection, record kind): sync position + health.
create table if not exists one_integrations.streams (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  connection_id uuid not null,
  provider text not null check (provider ~ '^[a-z0-9_]{2,40}$'),
  kind text not null check (kind ~ '^[a-z_]{2,40}$'),
  -- destination record type, e.g. 'crm.contact'; null = kind not imported
  record_ref text check (record_ref is null or record_ref ~ '^[a-z][a-z0-9-]*\.[a-z_]+$'),
  enabled boolean not null default true,
  interval_minutes int not null default 60 check (interval_minutes between 5 and 10080),
  conflict_policy text not null default 'keep_one' check (conflict_policy in ('keep_one', 'take_incoming')),
  status text not null default 'idle' check (status in ('idle', 'running', 'backoff', 'needs_attention', 'paused')),
  state jsonb not null default '{}',  -- engine StreamState (cursor, watermark, attempts, counts, lastError)
  next_run_at timestamptz,
  last_success_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, connection_id, kind)
);
create index if not exists streams_due on one_integrations.streams (workspace_id, next_run_at) where enabled;
select one.harden('one_integrations', 'streams');

-- Run history (last N per stream kept by the pruner).
create table if not exists one_integrations.runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  stream_id uuid not null references one_integrations.streams(id) on delete cascade,
  mode text not null check (mode in ('backfill', 'incremental', 'webhook', 'manual')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in ('ok', 'partial', 'failed', 'cancelled')),
  counts jsonb not null default '{}',
  -- plain-language message only; never provider bodies or credentials
  error_message text check (error_message is null or length(error_message) <= 500)
);
create index if not exists runs_stream on one_integrations.runs (workspace_id, stream_id, started_at desc);
select one.harden('one_integrations', 'runs');

-- External record <-> One record, with what we last wrote (three-way merge base) and its hash (idempotency).
create table if not exists one_integrations.record_links (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  connection_id uuid not null,
  kind text not null,
  external_id text not null check (length(external_id) between 1 and 255),
  record_ref text not null,
  record_id text not null,
  last_values jsonb not null default '{}',
  values_hash text not null,
  -- true when this source created the record (eligible for 'delete imported data')
  created_by_source boolean not null default false,
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, connection_id, kind, external_id)
);
create index if not exists record_links_record on one_integrations.record_links (workspace_id, record_ref, record_id);
select one.harden('one_integrations', 'record_links');

-- Review queue: fields One kept because they were edited in One since the last import.
create table if not exists one_integrations.conflicts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  connection_id uuid,
  import_id uuid,
  record_ref text not null,
  record_id text not null,
  external_id text,
  field text not null,
  one_value jsonb,
  incoming_value jsonb,
  status text not null default 'open' check (status in ('open', 'kept_one', 'took_incoming', 'dismissed')),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists conflicts_open_uq on one_integrations.conflicts (workspace_id, record_ref, record_id, field) where status = 'open';
create index if not exists conflicts_ws_open on one_integrations.conflicts (workspace_id, created_at desc) where status = 'open';
select one.harden('one_integrations', 'conflicts');

-- Field mapping per connection (or per saved import template) and kind: source field -> destination field | null.
create table if not exists one_integrations.mappings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  connection_id uuid,
  template_name text check (template_name is null or length(template_name) between 1 and 80),
  kind text not null,
  record_ref text not null,
  mapping jsonb not null default '{}',
  options jsonb not null default '{}',   -- e.g. {"dayFirst": true}
  updated_by uuid default one.current_principal_id(),
  updated_at timestamptz not null default now(),
  check (connection_id is not null or template_name is not null)
);
create unique index if not exists mappings_conn_uq on one_integrations.mappings (workspace_id, connection_id, kind) where connection_id is not null;
create unique index if not exists mappings_tpl_uq on one_integrations.mappings (workspace_id, record_ref, lower(template_name)) where template_name is not null;
select one.harden('one_integrations', 'mappings');

-- CSV / Excel imports (file kept in core file storage, owned by this module).
create table if not exists one_integrations.imports (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_ref text not null,
  file_id uuid,
  file_name text not null check (length(file_name) between 1 and 255),
  sheet text,
  status text not null default 'mapping' check (status in ('mapping', 'previewed', 'running', 'done', 'failed', 'undone')),
  mapping jsonb not null default '{}',
  options jsonb not null default '{}',
  total_rows int not null default 0 check (total_rows >= 0),
  counts jsonb not null default '{}',
  error_file_id uuid,
  created_ids text[] not null default '{}',
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists imports_ws on one_integrations.imports (workspace_id, created_at desc);
select one.harden('one_integrations', 'imports');

-- Outbound webhooks. Signing secret is in core's vault (connection of auth kind webhook_secret, id here).
create table if not exists one_integrations.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  url text not null check (url ~ '^https://' and length(url) <= 2000),
  description text check (description is null or length(description) <= 200),
  events text[] not null check (cardinality(events) between 1 and 100),
  secret_connection_id uuid not null,
  enabled boolean not null default true,
  disabled_reason text,
  failing_since timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
select one.harden('one_integrations', 'webhook_endpoints');

create table if not exists one_integrations.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  endpoint_id uuid not null references one_integrations.webhook_endpoints(id) on delete cascade,
  event_id text not null,
  event_type text not null,
  attempt int not null default 1 check (attempt between 1 and 50),
  status text not null check (status in ('pending', 'delivered', 'failed', 'gave_up')),
  response_code int,
  duration_ms int,
  next_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, endpoint_id, event_id, attempt)
);
create index if not exists deliveries_endpoint on one_integrations.webhook_deliveries (workspace_id, endpoint_id, created_at desc);
select one.harden('one_integrations', 'webhook_deliveries');

-- Inbound webhook addresses: hash of the URL token only; the verification secret is in the vault.
create table if not exists one_integrations.inbound_hooks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  connection_id uuid,
  token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
  verify_scheme text not null check (verify_scheme in ('stripe', 'twilio', 'svix', 'one_hmac', 'token_only')),
  record_ref text,
  enabled boolean not null default true,
  rejected_count int not null default 0,
  last_received_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, token_sha256)
);
select one.harden('one_integrations', 'inbound_hooks');

-- Security self-test: every table has RLS forced and no anon/authenticated/public grants.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_integrations' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_integrations tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_integrations' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_integrations';
  end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'one_integrations' and c.relkind = 'r'
                and not exists (select 1 from information_schema.columns k where k.table_schema = 'one_integrations' and k.table_name = c.relname and k.column_name = 'workspace_id' and k.is_nullable = 'NO')) then
    raise exception 'SECURITY SELF-TEST FAILED: a one_integrations table lacks a NOT NULL workspace_id';
  end if;
end $$;
