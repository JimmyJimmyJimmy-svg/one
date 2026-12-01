-- 0017: one card pays for AI on one workspace at a time.
-- Additive only: one column + two indexes on existing hardened tables, no new tables (RLS/policies unchanged, hardening).
-- Stripe's card fingerprint is the same for the same card number across customers; a card already backing AI on
-- another workspace is refused when added.
alter table one.ai_billing add column if not exists card_fingerprint text check (length(card_fingerprint) <= 64);
create index if not exists ai_billing_fingerprint on one.ai_billing (card_fingerprint)
  where card_fingerprint is not null and status in ('active', 'payment_failed');
-- The paid-AI gate sums the last 24 h of billable usage on every paid call (platform + new-workspace ceilings).
create index if not exists ai_usage_billable_at on one.ai_usage (at) where billable;
