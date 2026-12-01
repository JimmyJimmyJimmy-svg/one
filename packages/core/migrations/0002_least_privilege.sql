-- 0002: least privilege for one_app (module transactions) + visibility + rate limits + default-grant tracking.

-- one_app gets NOTHING on core tables except what transactional side effects and member lookups need.
do $$ declare t text; begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'one' and c.relkind = 'r' loop
    execute format('revoke all on one.%I from one_app', t);
  end loop;
end $$;
grant select on one.workspaces to one_app;
grant select (id, kind, name, email, avatar_url, workspace_id, description, created_at) on one.principals to one_app;
grant select on one.memberships to one_app;
grant select on one.notification_prefs to one_app;
grant insert on one.realtime_log, one.audit_log to one_app;
grant select, insert on one.events, one.notifications to one_app; -- RETURNING needs select (RLS-scoped)
grant select, insert on one.jobs to one_app;
grant select, insert, update, delete on one.search_documents to one_app;
-- identity sequences used by inserts
grant usage on sequence one.realtime_log_id_seq, one.audit_log_id_seq to one_app;

-- Visibility for private records.
alter table one.search_documents add column if not exists visible_to uuid[];
alter table one.files add column if not exists permission text;
alter table one.files add column if not exists visible_to uuid[];

-- Shared fixed-window rate limiter (privileged access only).
create table if not exists one.rate_limits (
  key text not null,
  window_start timestamptz not null,
  count int not null default 0,
  primary key (key, window_start)
);
alter table one.rate_limits enable row level security;
alter table one.rate_limits force row level security;
drop policy if exists deny_all on one.rate_limits;
create policy deny_all on one.rate_limits to one_app using (false);
revoke all on one.rate_limits from public, anon, authenticated, one_app;

-- Which default permissions were already granted to built-in roles (so later module versions add new keys once,
-- without re-adding keys an admin removed on purpose).
create table if not exists one.role_default_grants (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  role_id text not null,
  key text not null,
  primary key (workspace_id, role_id, key)
);
select one.harden('one', 'role_default_grants');
revoke all on one.role_default_grants from one_app;

-- Backfill: everything currently granted counts as granted.
insert into one.role_default_grants (workspace_id, role_id, key)
select r.workspace_id, r.id, unnest(r.permissions) from one.roles r where r.built_in and r.id <> 'owner'
on conflict do nothing;
