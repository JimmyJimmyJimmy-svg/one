-- Consent adjudication 2026-11-28 (coordinator, via core): a person signed up again on a form after
-- staff set "No permission" in CRM. Staff's No stays in force for sending. This records when they signed up again so
-- the contact shows "Signed up again on <date> after permission was removed" and the send estimate leaves them out.
-- Cleared when CRM's permission changes (e.g. staff restore it). No new table: RLS/policies of contacts unchanged.
alter table one_marketing.contacts add column if not exists signed_up_after_no_at timestamptz;
