-- 0004 (W1): inbound channels, email delivery feedback, test payments, object-storage-backed files.
-- All new tables are core-private: RLS forced, no grants to one_app/anon/authenticated (privileged access only).

-- Outbox: which module sent it + RFC Message-ID + tags, so delivery webhooks can be routed back.
alter table one.outbox add column if not exists module_id text;
alter table one.outbox add column if not exists message_id text;
alter table one.outbox add column if not exists tags jsonb;
create index if not exists outbox_provider_id on one.outbox (provider_id) where provider_id is not null;
create index if not exists outbox_message_id on one.outbox (message_id) where message_id is not null;

-- Reply addresses: r+<code>@<inbound domain> -> (workspace, module, token).
create table if not exists one.inbound_addresses (
  code text primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  token text not null,
  created_at timestamptz not null default now()
);
select one.harden('one', 'inbound_addresses');
revoke all on one.inbound_addresses from one_app;

-- Test-mode payment links (no live charges).
create table if not exists one.payment_links (
  id text primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  module_id text not null,
  reference text not null,
  description text not null,
  amount_cents bigint not null check (amount_cents > 0),
  currency text not null,
  metadata jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open','succeeded','failed','refunded')),
  live boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists payment_links_ws on one.payment_links (workspace_id, created_at desc);
select one.harden('one', 'payment_links');
revoke all on one.payment_links from one_app;

-- Provider webhook dedupe (retries deliver the same event id more than once). Not tenant-scoped.
create table if not exists one.webhook_receipts (
  provider text not null,
  event_id text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);
alter table one.webhook_receipts enable row level security;
alter table one.webhook_receipts force row level security;
drop policy if exists deny_all on one.webhook_receipts;
create policy deny_all on one.webhook_receipts to one_app using (false);
revoke all on one.webhook_receipts from public, anon, authenticated, one_app;

-- Files: bytes may live in object storage instead of the row.
alter table one.files alter column data drop not null;
alter table one.files add column if not exists storage_key text;

-- hardening self-test: anon must not read the new tables.
do $$ begin
  if exists (select 1 from information_schema.role_table_grants
             where table_schema = 'one' and table_name in ('inbound_addresses','payment_links','webhook_receipts')
               and grantee in ('anon','authenticated','public','one_app')) then
    raise exception 'SECURITY SELF-TEST FAILED: grants on new core tables';
  end if;
end $$;
