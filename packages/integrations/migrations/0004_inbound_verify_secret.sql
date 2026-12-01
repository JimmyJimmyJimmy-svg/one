-- integrations 0004 (2026-11-28): an inbound address names WHICH vault connection + secret key verifies its
-- signature, separately from the provider connection it triggers a sync for. Stripe webhook signing secrets
-- (whsec_) are a different secret from the API key, so they live in their own webhook_secret connection; Twilio
-- signs with the account Auth Token already stored on the provider connection (key "auth_token").
alter table one_integrations.inbound_hooks add column if not exists verify_connection_id uuid;
alter table one_integrations.inbound_hooks add column if not exists verify_key text not null default 'secret'
  check (verify_key ~ '^[a-z0-9_]{1,40}$');
-- Rows from before 0004 verified with connection_id + "secret".
update one_integrations.inbound_hooks set verify_connection_id = connection_id where verify_connection_id is null and verify_scheme <> 'token_only';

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
