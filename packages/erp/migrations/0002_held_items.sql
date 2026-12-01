-- Work that arrived while Operations was switched off (owner policy 2026-11-26, review pending).
-- Automatic actions (a draft invoice for a won deal) are NOT run late: the item is kept here and a person
-- reviews it ("N items arrived while this app was off"): create the invoice, or dismiss.
create table if not exists one_erp.held_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null check (kind in ('deal_won')),
  source_event_id text not null,
  payload jsonb not null default '{}'::jsonb,
  arrived_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text check (resolution in ('invoiced','dismissed')),
  invoice_id uuid,
  unique (workspace_id, source_event_id)
);
create index if not exists held_items_open on one_erp.held_items (workspace_id, arrived_at) where resolved_at is null;
select one.harden('one_erp', 'held_items');
