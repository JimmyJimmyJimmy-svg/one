-- W2 adjudication (app switched off): items that arrived while Marketing was off. Data-capture events (contacts,
-- consent, opt-outs, bounces) are applied on re-enable; automatic actions they would have started (sequence
-- enrollments) are NOT run and are listed here for review. reviewed_at = someone looked at the list.
-- Same shape as one_crm.offline_items (one pattern across apps).
create table if not exists one_marketing.offline_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  event_id text not null,
  event_type text not null,
  summary text not null,
  contact_id uuid references one_marketing.contacts(id) on delete set null,
  -- Sequences the event would have started for this person (ids; may be empty when nothing was skipped).
  sequence_ids uuid[] not null default '{}',
  skipped_actions boolean not null default false,
  arrived_at timestamptz not null,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  -- Set when someone chose to start the skipped sequences anyway.
  started_at timestamptz,
  unique (workspace_id, event_id)
);
create index if not exists offline_items_ws_open on one_marketing.offline_items (workspace_id, created_at desc) where reviewed_at is null;
select one.harden('one_marketing', 'offline_items');

-- Hardening self-test: RLS forced on every one_marketing table, no anon/authenticated/public grants, no definer functions.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_marketing' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_marketing tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants
              where table_schema = 'one_marketing' and lower(grantee) in ('anon', 'authenticated', 'public')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_marketing';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'one_marketing' and p.prosecdef) then
    raise exception 'SECURITY SELF-TEST FAILED: definer-rights function in one_marketing';
  end if;
end $$;
