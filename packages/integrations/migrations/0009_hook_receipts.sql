-- integrations 0009: replay guard for receiving
-- addresses. Each accepted request's replay key (signed parts only, hashed) is stored once per hook; a second insert
-- of the same key finds the row. Unlike a fixed-window counter there is no window edge to slip a copy through.
-- Rows older than 3 days are pruned when new ones arrive (Stripe retries for up to 3 days).
create unique index if not exists inbound_hooks_ws_id_uq on one_integrations.inbound_hooks (workspace_id, id);
create table if not exists one_integrations.hook_receipts (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  hook_id uuid not null,
  key_sha256 text not null check (key_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now(),
  primary key (workspace_id, hook_id, key_sha256),
  constraint hook_receipts_ws_hook_fkey foreign key (workspace_id, hook_id) references one_integrations.inbound_hooks (workspace_id, id) on delete cascade
);
create index if not exists hook_receipts_age on one_integrations.hook_receipts (received_at);
select one.harden('one_integrations', 'hook_receipts');

-- Security self-test (same rule as 0001): RLS forced and no anon/authenticated/public grants on every table.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_integrations' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_integrations tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants where table_schema = 'one_integrations' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_integrations';
  end if;
end $$;
