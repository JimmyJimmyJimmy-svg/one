-- Cluster roles One's migrations expect. Run once per Postgres server, as a superuser:
--   psql -v ON_ERROR_STOP=1 -f selfhost/sql/roles.sql
-- install.sh runs it for you. Safe to run again (creates only what is missing).
--
--   one_app        the restricted role every tenant transaction switches to; row-level security applies to it.
--   anon,          the migrations revoke every privilege from these two (they exist on hosted Postgres services
--   authenticated  that expose a REST API); creating them here lets the same migrations run on plain Postgres.
--   postgres       the migrations grant one_app to it; most installations already have it as the superuser.
-- None of these roles can log in.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'one_app') then
    create role one_app nologin noinherit nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'postgres') then
    create role postgres nologin;
  end if;
end $$;
