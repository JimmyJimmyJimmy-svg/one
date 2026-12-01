-- Independent checker 2026-11-28 (finding 11): foreign-key checks bypass row-level security, so child rows must
-- reference the parent by (workspace_id, id); a row can then never point at, or be cascaded by, another workspace.
create unique index if not exists streams_ws_id_uq on one_integrations.streams (workspace_id, id);
create unique index if not exists webhook_endpoints_ws_id_uq on one_integrations.webhook_endpoints (workspace_id, id);
alter table one_integrations.runs drop constraint if exists runs_stream_id_fkey;
alter table one_integrations.runs drop constraint if exists runs_ws_stream_fkey;
alter table one_integrations.runs add constraint runs_ws_stream_fkey
  foreign key (workspace_id, stream_id) references one_integrations.streams (workspace_id, id) on delete cascade;
alter table one_integrations.webhook_deliveries drop constraint if exists webhook_deliveries_endpoint_id_fkey;
alter table one_integrations.webhook_deliveries drop constraint if exists deliveries_ws_endpoint_fkey;
alter table one_integrations.webhook_deliveries add constraint deliveries_ws_endpoint_fkey
  foreign key (workspace_id, endpoint_id) references one_integrations.webhook_endpoints (workspace_id, id) on delete cascade;

-- Security self-test (same rule as 0001): RLS forced and no anon/authenticated/public grants on every table.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'one_integrations' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity);
  if bad is not null then raise exception 'SECURITY SELF-TEST FAILED: RLS not forced on one_integrations tables: %', bad; end if;
  if exists (select 1 from information_schema.role_table_grants where table_schema = 'one_integrations' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC')) then
    raise exception 'SECURITY SELF-TEST FAILED: anon/authenticated/public grants on one_integrations';
  end if;
end $$;
