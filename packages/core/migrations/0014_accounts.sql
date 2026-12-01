-- 0014: public sign-up accounts.
--   * email verification for password sign-ups (one.email_verifications: hashed single-use tokens, 24 h)
--   * consent record on the principal (terms_version + terms_accepted_at)
--   * account deletion marker (deleted_at; deleted principals are anonymised, never signed in again)
--   * accounts that existed before this change are marked verified (no lock-out of existing users)
-- Core-private (table hardening): the new table has RLS forced + a deny policy and no grants to one_app / anon.

alter table one.principals add column if not exists terms_version text check (length(terms_version) <= 40);
alter table one.principals add column if not exists terms_accepted_at timestamptz;
alter table one.principals add column if not exists deleted_at timestamptz;

-- Existing users (invited people, earlier password sign-ups) keep working: treat them as verified.
update one.principals set email_verified_at = coalesce(created_at, now())
  where kind = 'user' and email_verified_at is null;

create table if not exists one.email_verifications (
  -- sha256 of the token in the emailed link (the raw token is never stored).
  token_hash text primary key,
  principal_id uuid not null references one.principals(id) on delete cascade,
  email text not null check (length(email) <= 320),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists email_verifications_principal on one.email_verifications (principal_id, created_at desc);
create index if not exists email_verifications_expires on one.email_verifications (expires_at);

alter table one.email_verifications enable row level security;
alter table one.email_verifications force row level security;
drop policy if exists deny_all on one.email_verifications;
create policy deny_all on one.email_verifications to one_app using (false);
revoke all on one.email_verifications from public, anon, authenticated, one_app;

-- Self-test (table hardening).
do $$
begin
  if has_table_privilege('anon', 'one.email_verifications', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.email_verifications'; end if;
  if has_table_privilege('one_app', 'one.email_verifications', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.email_verifications'; end if;
end $$;
