-- 0015: AI billed at provider cost + markup. Money is integer nano-dollars (1e-9 USD) on usage rows and
-- integer cents on invoices; never floats. Core-private (table hardening): RLS forced, no grants to anon/authenticated/public,
-- and one_app (tenant connection) cannot read or write the billing tables; only core's privileged code does.

-- One row per workspace that has started paid AI. status: none (customer made, no card yet), active (card on file,
-- gate open), payment_failed (last invoice not paid, gate closed), removed (card removed, gate closed).
create table if not exists one.ai_billing (
  workspace_id uuid primary key references one.workspaces(id) on delete cascade,
  stripe_customer_id text check (length(stripe_customer_id) <= 255),
  payment_method_id text check (length(payment_method_id) <= 255),
  card_brand text check (length(card_brand) <= 40),
  card_last4 text check (card_last4 ~ '^[0-9]{4}$'),
  status text not null default 'none' check (status in ('none', 'active', 'payment_failed', 'removed')),
  spend_limit_cents int not null default 2500 check (spend_limit_cents between 500 and 100000),
  checkout_session_id text check (length(checkout_session_id) <= 255),
  -- Spend alerts already sent this period (80 then 100), so each goes out once per period.
  alerted_period text check (alerted_period ~ '^[0-9]{4}-[0-9]{2}$'),
  alerted_pct int not null default 0 check (alerted_pct in (0, 80, 100)),
  activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Not unique: stripe-mock answers every create with the same canned id (tests); real ids are unique anyway.
create index if not exists ai_billing_customer on one.ai_billing (stripe_customer_id) where stripe_customer_id is not null;
select one.harden('one', 'ai_billing');
revoke all on one.ai_billing from one_app;

-- One row per workspace per billed month (period = 'YYYY-MM', UTC). The unique key makes invoicing idempotent.
-- status: pending (being created), open (sent to Stripe, not yet paid), paid, failed (payment failed),
-- carried (below Stripe's minimum charge; its usage rolls into the next month's invoice).
create table if not exists one.ai_invoices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  period text not null check (period ~ '^[0-9]{4}-[0-9]{2}$'),
  status text not null default 'pending' check (status in ('pending', 'open', 'paid', 'failed', 'carried')),
  amount_cents bigint not null default 0 check (amount_cents >= 0),
  billed_nano bigint not null default 0 check (billed_nano >= 0),
  items jsonb not null default '[]'::jsonb,
  stripe_invoice_id text check (length(stripe_invoice_id) <= 255),
  last_error text check (length(last_error) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, period)
);
create unique index if not exists ai_invoices_stripe on one.ai_invoices (stripe_invoice_id) where stripe_invoice_id is not null;
select one.harden('one', 'ai_invoices');
revoke all on one.ai_invoices from one_app;

-- Usage rows carry their own price, markup and amounts, so a bill can be re-derived from the row alone.
-- cost_nano = provider list price x tokens; billed_nano = cost_nano x markup_bp / 10000 (half up).
-- billable = the workspace pays for AI by card (false for the platform override and for test runs).
alter table one.ai_usage add column if not exists cached_input_tokens int not null default 0;
alter table one.ai_usage add column if not exists price_in_nano int;
alter table one.ai_usage add column if not exists price_cached_nano int;
alter table one.ai_usage add column if not exists price_out_nano int;
alter table one.ai_usage add column if not exists markup_bp int;
alter table one.ai_usage add column if not exists cost_nano bigint;
alter table one.ai_usage add column if not exists billed_nano bigint;
alter table one.ai_usage add column if not exists billable boolean not null default false;
alter table one.ai_usage add column if not exists invoice_id uuid references one.ai_invoices(id) on delete set null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ai_usage_money_ok') then
    alter table one.ai_usage add constraint ai_usage_money_ok check (
      cached_input_tokens >= 0 and cached_input_tokens <= greatest(input_tokens, 0)
      and (cost_nano is null or cost_nano >= 0) and (billed_nano is null or billed_nano >= 0)
      and (not billable or (cost_nano is not null and billed_nano is not null and markup_bp is not null)));
  end if;
end $$;
create index if not exists ai_usage_billable_open on one.ai_usage (workspace_id, at) where billable and invoice_id is null;
create index if not exists ai_usage_invoice on one.ai_usage (invoice_id) where invoice_id is not null;

-- Self-test (table hardening): neither anon nor one_app can read the billing tables.
do $$
begin
  if has_table_privilege('anon', 'one.ai_billing', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.ai_billing'; end if;
  if has_table_privilege('one_app', 'one.ai_billing', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.ai_billing'; end if;
  if has_table_privilege('anon', 'one.ai_invoices', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.ai_invoices'; end if;
  if has_table_privilege('one_app', 'one.ai_invoices', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.ai_invoices'; end if;
end $$;
