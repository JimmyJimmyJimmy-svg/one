-- 0016: AI metering fixes from an independent metering check (M1-M3 below).
-- Additive only: two columns on existing hardened tables, no new tables (RLS/policies unchanged, hardening).
-- M1/M2: a usage row is "reserved" from the call's start until its real usage is recorded. Reserved rows are never
-- invoiced; a call that fails or is never settled is not billed (reserved -> false, billable -> false).
alter table one.ai_usage add column if not exists reserved boolean not null default false;
create index if not exists ai_usage_reserved on one.ai_usage (at) where reserved;
-- M3: invoice charge progress, so a retry never posts the same items again and stops after a bounded number of tries.
alter table one.ai_invoices add column if not exists items_posted_at timestamptz;
alter table one.ai_invoices add column if not exists finalized_at timestamptz;
alter table one.ai_invoices add column if not exists attempts int not null default 0;
