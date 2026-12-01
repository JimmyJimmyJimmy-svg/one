-- M3 archive seam (crm 2026-11-28): CRM archives (not deletes) records a member imported and then undid; they can
-- be brought back. Marketing keeps the row (history, unsubscribes) but hides it and sends nothing while archived_at is
-- set; CRM's restore (crm.contact.created restored:true) clears it. Column only on an existing table: RLS, policies
-- and grants of one_marketing.contacts are unchanged (hardening rule: no new table, no new grant, no new function).
alter table one_marketing.contacts add column if not exists archived_at timestamptz;
