-- Owner ruling M3 (2026-11-28): a member with crm.records.edit (no crm.records.delete) who undoes their own import, or
-- whose sync reports records deleted upstream, ARCHIVES them: the records leave Sales but can be brought back, and the
-- archive is audited. People with crm.records.delete remove them as before (CRM removal is always deleted_at; rows stay
-- so opt-outs carry over to a re-added person, see records.inheritOptOuts).
-- One row per archived record. unlinked_contact_ids: contacts whose company link was cleared when a company was archived,
-- so a restore can put the links back. No personal data: ids only.
create table if not exists one_crm.import_archive (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_type text not null check (record_type in ('contact', 'company', 'deal')),
  record_id uuid not null,
  archived_by uuid not null,
  archived_at timestamptz not null default now(),
  reason text not null default 'undo_import' check (reason in ('undo_import', 'sync_deleted')),
  unlinked_contact_ids uuid[] not null default '{}',
  restored_at timestamptz,
  restored_by uuid
);
create index if not exists import_archive_open on one_crm.import_archive (workspace_id, archived_by, archived_at desc) where restored_at is null;
create unique index if not exists import_archive_record_open on one_crm.import_archive (workspace_id, record_type, record_id) where restored_at is null;
select one.harden('one_crm', 'import_archive');

-- Hardening self-test (same as 0011).
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_crm' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_crm tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_crm' and lower(grantee) in ('anon', 'authenticated', 'public')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_crm';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'one_crm' and p.prosecdef) then
    raise exception 'SECURITY SELF-TEST FAILED: definer-rights function in one_crm';
  end if;
end $$;
