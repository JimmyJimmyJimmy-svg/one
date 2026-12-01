-- @one/erp v1 schema: one ledger under invoices, expenses, bank, stock and payroll.
-- Conventions (CONTRACT v0 §5): every table has workspace_id + one.harden() (RLS tenant policy, no anon/authenticated).
-- Money = bigint minor units + text currency. Quantities = numeric(18,4). Principal ids are uuids without FK.
create schema if not exists one_erp;
select one.harden_schema('one_erp');

-- ───────────── books (one row per workspace) ─────────────
create table if not exists one_erp.books (
  workspace_id uuid primary key references one.workspaces(id) on delete cascade,
  base_currency text not null default 'USD',
  country text not null default 'XX',
  fiscal_year_start_month int not null default 1 check (fiscal_year_start_month between 1 and 12),
  prices_include_tax boolean not null default false,
  lock_date date,
  numbering jsonb not null default '{}'::jsonb,          -- { invoice: {prefix,next,padding}, ... }
  reminder_offsets int[] not null default '{-3,7,14}',
  payment_terms_days int not null default 30,
  invoice_note text not null default '',
  allow_negative_stock boolean not null default false,
  setup_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
select one.harden('one_erp', 'books');

-- ───────────── chart of accounts ─────────────
create table if not exists one_erp.accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  code text not null,
  name text not null,
  type text not null check (type in ('asset','liability','equity','income','expense')),
  subtype text not null default 'other' check (subtype in ('bank','cash','ar','ap','tax','inventory','cogs','fx','retained','wages','clearing','other')),
  cash_flow_category text check (cash_flow_category in ('operating','investing','financing')),
  is_system boolean not null default false,
  description text not null default '',
  archived_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  unique (workspace_id, code)
);
create index if not exists accounts_ws on one_erp.accounts (workspace_id, type, code);
select one.harden('one_erp', 'accounts');

-- ───────────── tax + fx ─────────────
create table if not exists one_erp.tax_rates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  key text,
  name text not null,
  components jsonb not null default '[]'::jsonb,         -- [{ id, name, ratePercent, accountId }]
  archived_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists tax_rates_ws on one_erp.tax_rates (workspace_id, name);
select one.harden('one_erp', 'tax_rates');

create table if not exists one_erp.fx_rates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  currency text not null,                                -- 1 currency = rate base
  day date not null,
  rate numeric(20,8) not null check (rate > 0),
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  unique (workspace_id, currency, day)
);
select one.harden('one_erp', 'fx_rates');

-- ───────────── parties (customers + suppliers; linked to CRM by id) ─────────────
create table if not exists one_erp.parties (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null default 'customer' check (kind in ('customer','supplier','both')),
  name text not null,
  email text,
  phone text,
  tax_number text,
  address text not null default '',
  currency text,
  payment_terms_days int,
  crm_company_id text,
  crm_contact_id text,
  notes text not null default '',
  archived_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists parties_ws on one_erp.parties (workspace_id, lower(name));
create unique index if not exists parties_crm_company on one_erp.parties (workspace_id, crm_company_id) where crm_company_id is not null;
select one.harden('one_erp', 'parties');

-- ───────────── ledger ─────────────
create table if not exists one_erp.journal_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  number bigint not null,
  day date not null,
  source_type text not null check (source_type in ('manual','invoice','credit_note','payment','expense','bank','stock','payroll','fx','opening')),
  source_id uuid,
  memo text not null default '',
  reversed_by uuid,
  reverses_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  unique (workspace_id, number)
);
create index if not exists journal_entries_day on one_erp.journal_entries (workspace_id, day);
create index if not exists journal_entries_src on one_erp.journal_entries (workspace_id, source_type, source_id);
select one.harden('one_erp', 'journal_entries');

create table if not exists one_erp.journal_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  entry_id uuid not null references one_erp.journal_entries(id) on delete cascade,
  day date not null,                                     -- copy of entry day (report scans)
  account_id uuid not null references one_erp.accounts(id),
  party_id uuid references one_erp.parties(id),
  debit bigint not null default 0 check (debit >= 0),
  credit bigint not null default 0 check (credit >= 0),
  currency text,
  amount_doc bigint,
  tax_rate_id uuid,
  tax_component_id text,
  tax_base bigint,
  tax_side text check (tax_side in ('sales','purchase')),
  memo text not null default '',
  check ((debit > 0) <> (credit > 0))
);
create index if not exists journal_lines_acct on one_erp.journal_lines (workspace_id, account_id, day);
create index if not exists journal_lines_entry on one_erp.journal_lines (entry_id);
select one.harden('one_erp', 'journal_lines');

-- Every entry balances at commit (defence in depth; the domain layer already validates).
create or replace function one_erp.check_entry_balanced() returns trigger language plpgsql as $$
declare d bigint; c bigint; eid uuid;
begin
  eid := coalesce(new.entry_id, old.entry_id);
  select coalesce(sum(debit),0), coalesce(sum(credit),0) into d, c from one_erp.journal_lines where entry_id = eid;
  if d <> c then raise exception 'journal entry % does not balance (% vs %)', eid, d, c; end if;
  return null;
end $$;
drop trigger if exists journal_lines_balanced on one_erp.journal_lines;
create constraint trigger journal_lines_balanced after insert or update or delete on one_erp.journal_lines
  deferrable initially deferred for each row execute function one_erp.check_entry_balanced();

-- ───────────── sales ─────────────
create table if not exists one_erp.recurring_invoices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  template_invoice_id uuid not null,
  interval text not null check (interval in ('week','month','quarter','year')),
  interval_count int not null default 1 check (interval_count between 1 and 36),
  start_date date not null,
  end_date date,
  generated_count int not null default 0,
  next_date date,
  auto_issue boolean not null default false,
  auto_send boolean not null default false,
  active boolean not null default true,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
create index if not exists recurring_next on one_erp.recurring_invoices (workspace_id, active, next_date);
select one.harden('one_erp', 'recurring_invoices');

create table if not exists one_erp.invoices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null default 'invoice' check (kind in ('invoice','credit_note')),
  number text,
  party_id uuid references one_erp.parties(id),
  issue_date date not null default current_date,
  due_date date,
  currency text not null,
  fx_rate numeric(20,8) not null default 1,
  prices_include_tax boolean not null default false,
  status text not null default 'draft' check (status in ('draft','issued','partially_paid','paid','void')),
  subtotal bigint not null default 0,
  tax_total bigint not null default 0,
  total bigint not null default 0,
  amount_due bigint not null default 0,                  -- document currency
  base_total bigint not null default 0,
  base_due bigint not null default 0,                    -- base currency, as carried on AR
  reference text not null default '',
  notes text not null default '',
  credit_for_id uuid,                                    -- credit note -> original invoice
  recurring_id uuid,
  crm_deal_id text,
  pay_url text,
  pay_ref text,
  entry_id uuid,
  sent_at timestamptz,
  last_viewed_at timestamptz,
  voided_at timestamptz,
  source_event_id text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists invoices_number on one_erp.invoices (workspace_id, kind, number) where number is not null;
create index if not exists invoices_status on one_erp.invoices (workspace_id, status, due_date);
create index if not exists invoices_party on one_erp.invoices (workspace_id, party_id);
create unique index if not exists invoices_source_event on one_erp.invoices (workspace_id, source_event_id) where source_event_id is not null;
select one.harden('one_erp', 'invoices');

create table if not exists one_erp.invoice_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  invoice_id uuid not null references one_erp.invoices(id) on delete cascade,
  position int not null default 0,
  item_id uuid,
  description text not null default '',
  quantity numeric(18,4) not null default 1,
  unit_price bigint not null default 0,
  discount_bps int not null default 0,
  tax_rate_id uuid,
  account_id uuid,
  net bigint not null default 0,
  tax bigint not null default 0,
  gross bigint not null default 0,
  timesheet_entry_ids uuid[] not null default '{}'
);
create index if not exists invoice_lines_inv on one_erp.invoice_lines (invoice_id, position);
select one.harden('one_erp', 'invoice_lines');

create table if not exists one_erp.invoice_reminders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  invoice_id uuid not null references one_erp.invoices(id) on delete cascade,
  offset_days int not null,
  status text not null default 'sent' check (status in ('sent','skipped','failed')),
  sent_at timestamptz not null default now(),
  unique (invoice_id, offset_days)
);
select one.harden('one_erp', 'invoice_reminders');

create table if not exists one_erp.payments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  direction text not null check (direction in ('in','out')),
  party_id uuid references one_erp.parties(id),
  day date not null,
  amount bigint not null check (amount > 0),
  currency text not null,
  fx_rate numeric(20,8) not null default 1,
  account_id uuid not null references one_erp.accounts(id),
  method text not null default 'bank' check (method in ('bank','cash','card','online','other')),
  reference text not null default '',
  provider_ref text,
  bank_line_id uuid,
  entry_id uuid,
  voided_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
create index if not exists payments_ws on one_erp.payments (workspace_id, day desc);
create unique index if not exists payments_provider on one_erp.payments (workspace_id, provider_ref) where provider_ref is not null;
select one.harden('one_erp', 'payments');

create table if not exists one_erp.payment_allocations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  payment_id uuid not null references one_erp.payments(id) on delete cascade,
  invoice_id uuid references one_erp.invoices(id),
  expense_id uuid,
  amount bigint not null check (amount > 0),
  base_cleared bigint not null default 0,
  check ((invoice_id is null) <> (expense_id is null))
);
create index if not exists payment_alloc_inv on one_erp.payment_allocations (workspace_id, invoice_id);
create index if not exists payment_alloc_exp on one_erp.payment_allocations (workspace_id, expense_id);
select one.harden('one_erp', 'payment_allocations');

-- ───────────── purchases ─────────────
create table if not exists one_erp.expenses (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  number text,
  party_id uuid references one_erp.parties(id),
  day date not null default current_date,
  due_date date,                                         -- null = paid now from paid_from_account_id
  currency text not null,
  fx_rate numeric(20,8) not null default 1,
  prices_include_tax boolean not null default true,
  status text not null default 'draft' check (status in ('draft','submitted','approved','posted','paid','rejected','void')),
  description text not null default '',
  reference text not null default '',
  subtotal bigint not null default 0,
  tax_total bigint not null default 0,
  total bigint not null default 0,
  amount_due bigint not null default 0,
  base_total bigint not null default 0,
  base_due bigint not null default 0,
  paid_from_account_id uuid,
  po_id uuid,
  receipt_file_ids uuid[] not null default '{}',
  submitted_by uuid,
  approved_by uuid,
  rejected_reason text,
  entry_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists expenses_number on one_erp.expenses (workspace_id, number) where number is not null;
create index if not exists expenses_status on one_erp.expenses (workspace_id, status, day desc);
create index if not exists expenses_party on one_erp.expenses (workspace_id, party_id);
select one.harden('one_erp', 'expenses');

create table if not exists one_erp.expense_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  expense_id uuid not null references one_erp.expenses(id) on delete cascade,
  position int not null default 0,
  item_id uuid,
  description text not null default '',
  quantity numeric(18,4) not null default 1,
  unit_price bigint not null default 0,
  tax_rate_id uuid,
  account_id uuid,
  net bigint not null default 0,
  tax bigint not null default 0,
  gross bigint not null default 0
);
create index if not exists expense_lines_exp on one_erp.expense_lines (expense_id, position);
select one.harden('one_erp', 'expense_lines');

-- ───────────── bank ─────────────
create table if not exists one_erp.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  account_id uuid not null references one_erp.accounts(id),
  name text not null,
  currency text not null,
  csv_mapping jsonb,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, account_id)
);
select one.harden('one_erp', 'bank_accounts');

create table if not exists one_erp.bank_imports (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  bank_account_id uuid not null references one_erp.bank_accounts(id) on delete cascade,
  file_name text not null default '',
  file_id uuid,
  line_count int not null default 0,
  duplicate_count int not null default 0,
  imported_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
select one.harden('one_erp', 'bank_imports');

create table if not exists one_erp.bank_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  bank_account_id uuid not null references one_erp.bank_accounts(id) on delete cascade,
  import_id uuid references one_erp.bank_imports(id) on delete set null,
  day date not null,
  description text not null default '',
  reference text not null default '',
  amount bigint not null,                                -- + in, - out
  balance bigint,
  external_hash text not null,
  status text not null default 'unmatched' check (status in ('unmatched','matched','created','transfer','skipped')),
  entry_id uuid,
  payment_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  unique (workspace_id, bank_account_id, external_hash)
);
create index if not exists bank_lines_status on one_erp.bank_lines (workspace_id, bank_account_id, status, day desc);
select one.harden('one_erp', 'bank_lines');

create table if not exists one_erp.bank_rules (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  priority int not null default 100,
  bank_account_id uuid,
  match jsonb not null default '{}'::jsonb,              -- { contains, direction, amountMin, amountMax }
  action jsonb not null default '{}'::jsonb,             -- { accountId, partyId, taxRateId }
  active boolean not null default true,
  created_at timestamptz not null default now()
);
select one.harden('one_erp', 'bank_rules');

-- ───────────── inventory ─────────────
create table if not exists one_erp.items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sku text not null,
  name text not null,
  description text not null default '',
  kind text not null default 'stock' check (kind in ('stock','service')),
  unit text not null default 'unit',
  sale_price bigint not null default 0,
  purchase_price bigint not null default 0,
  sale_tax_rate_id uuid,
  purchase_tax_rate_id uuid,
  income_account_id uuid,
  expense_account_id uuid,
  reorder_point numeric(18,4),
  stock_value bigint not null default 0,                 -- total value on hand (average cost basis)
  archived_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, sku)
);
create index if not exists items_ws on one_erp.items (workspace_id, lower(name));
select one.harden('one_erp', 'items');

create table if not exists one_erp.stock_locations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  is_default boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);
select one.harden('one_erp', 'stock_locations');

create table if not exists one_erp.stock_levels (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  item_id uuid not null references one_erp.items(id) on delete cascade,
  location_id uuid not null references one_erp.stock_locations(id) on delete cascade,
  on_hand numeric(18,4) not null default 0,
  primary key (workspace_id, item_id, location_id)
);
select one.harden('one_erp', 'stock_levels');

create table if not exists one_erp.stock_movements (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  item_id uuid not null references one_erp.items(id) on delete cascade,
  location_id uuid not null references one_erp.stock_locations(id),
  day date not null default current_date,
  qty numeric(18,4) not null,                            -- signed
  value bigint not null default 0,                       -- signed base value moved
  reason text not null check (reason in ('opening','receipt','sale','return','adjustment','transfer_in','transfer_out')),
  source_type text,
  source_id uuid,
  note text not null default '',
  entry_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
create index if not exists stock_movements_item on one_erp.stock_movements (workspace_id, item_id, created_at desc);
select one.harden('one_erp', 'stock_movements');

create table if not exists one_erp.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  number text,
  party_id uuid references one_erp.parties(id),
  status text not null default 'draft' check (status in ('draft','sent','partially_received','received','closed','cancelled')),
  order_date date not null default current_date,
  expected_date date,
  currency text not null,
  location_id uuid,
  notes text not null default '',
  total bigint not null default 0,
  sent_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists po_number on one_erp.purchase_orders (workspace_id, number) where number is not null;
select one.harden('one_erp', 'purchase_orders');

create table if not exists one_erp.purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  po_id uuid not null references one_erp.purchase_orders(id) on delete cascade,
  position int not null default 0,
  item_id uuid,
  description text not null default '',
  quantity numeric(18,4) not null default 1,
  quantity_received numeric(18,4) not null default 0,
  quantity_billed numeric(18,4) not null default 0,
  unit_price bigint not null default 0,
  tax_rate_id uuid
);
create index if not exists po_lines_po on one_erp.purchase_order_lines (po_id, position);
select one.harden('one_erp', 'purchase_order_lines');

-- ───────────── people ─────────────
create table if not exists one_erp.people (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  principal_id uuid,                                     -- linked workspace member (optional)
  name text not null,
  email text,
  phone text,
  job_title text not null default '',
  department text not null default '',
  manager_id uuid references one_erp.people(id) on delete set null,
  start_date date,
  end_date date,
  employment_type text not null default 'full_time' check (employment_type in ('full_time','part_time','contractor','intern')),
  pay_type text not null default 'none' check (pay_type in ('salary','hourly','none')),
  pay_rate bigint not null default 0,                    -- salary = per year; hourly = per hour (minor units)
  pay_currency text,
  pay_frequency text not null default 'monthly' check (pay_frequency in ('weekly','biweekly','semimonthly','monthly')),
  deductions jsonb not null default '[]'::jsonb,         -- [{label, fixed?, bps?}]
  employer_costs jsonb not null default '[]'::jsonb,
  hourly_bill_rate bigint not null default 0,
  sensitive jsonb not null default '{}'::jsonb,          -- address, bank, emergency contact (erp.people.manage only)
  archived_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists people_ws on one_erp.people (workspace_id, lower(name));
create unique index if not exists people_principal on one_erp.people (workspace_id, principal_id) where principal_id is not null;
select one.harden('one_erp', 'people');

create table if not exists one_erp.timeoff_policies (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  days_per_year numeric(6,2) not null default 0,
  carry_over_max numeric(6,2),
  allow_negative boolean not null default false,
  is_default boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);
select one.harden('one_erp', 'timeoff_policies');

create table if not exists one_erp.timeoff_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  person_id uuid not null references one_erp.people(id) on delete cascade,
  policy_id uuid not null references one_erp.timeoff_policies(id),
  start_date date not null,
  end_date date not null,
  half_day_start boolean not null default false,
  half_day_end boolean not null default false,
  days numeric(6,2) not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  note text not null default '',
  decided_by uuid,
  decided_at timestamptz,
  decision_note text not null default '',
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  check (end_date >= start_date)
);
create index if not exists timeoff_person on one_erp.timeoff_requests (workspace_id, person_id, start_date);
select one.harden('one_erp', 'timeoff_requests');

create table if not exists one_erp.timesheets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  person_id uuid not null references one_erp.people(id) on delete cascade,
  week_start date not null,
  status text not null default 'draft' check (status in ('draft','submitted','approved','rejected')),
  submitted_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  decision_note text not null default '',
  created_at timestamptz not null default now(),
  unique (workspace_id, person_id, week_start)
);
select one.harden('one_erp', 'timesheets');

create table if not exists one_erp.timesheet_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  timesheet_id uuid not null references one_erp.timesheets(id) on delete cascade,
  day date not null,
  hours numeric(5,2) not null check (hours > 0 and hours <= 24),
  billable boolean not null default false,
  party_id uuid references one_erp.parties(id),
  description text not null default '',
  invoice_line_id uuid
);
create index if not exists ts_entries_sheet on one_erp.timesheet_entries (timesheet_id, day);
create index if not exists ts_entries_unbilled on one_erp.timesheet_entries (workspace_id, billable, party_id) where invoice_line_id is null;
select one.harden('one_erp', 'timesheet_entries');

create table if not exists one_erp.payroll_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  number text,
  period_start date not null,
  period_end date not null,
  pay_date date not null,
  frequency text not null default 'monthly' check (frequency in ('weekly','biweekly','semimonthly','monthly')),
  currency text not null,
  status text not null default 'draft' check (status in ('draft','finalized')),
  entry_id uuid,
  finalized_by uuid,
  finalized_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  check (period_end >= period_start)
);
select one.harden('one_erp', 'payroll_runs');

create table if not exists one_erp.payslips (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  run_id uuid not null references one_erp.payroll_runs(id) on delete cascade,
  person_id uuid not null references one_erp.people(id),
  hours numeric(8,2),
  gross bigint not null default 0,
  deductions jsonb not null default '[]'::jsonb,         -- [{label, amount}]
  employer_costs jsonb not null default '[]'::jsonb,
  net bigint not null default 0,
  currency text not null,
  unique (run_id, person_id)
);
create index if not exists payslips_person on one_erp.payslips (workspace_id, person_id);
select one.harden('one_erp', 'payslips');

-- ───────────── automation bookkeeping ─────────────
create table if not exists one_erp.processed_events (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  event_id text not null,
  subscription text not null,
  processed_at timestamptz not null default now(),
  primary key (workspace_id, subscription, event_id)
);
select one.harden('one_erp', 'processed_events');

create table if not exists one_erp.findings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null,
  severity text not null default 'low' check (severity in ('low','medium','high')),
  record_type text not null,
  record_ids uuid[] not null default '{}',
  detail text not null default '',
  dismissed_at timestamptz,
  dismissed_by uuid,
  fingerprint text not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, fingerprint)
);
select one.harden('one_erp', 'findings');
