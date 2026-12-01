-- 0010 (W3 core, contract v1.2.1): AI team page. What a workspace tells each agent (instructions, knowledge notes,
-- attached files), which apps it may use (null = all active) and whether it is paused. Read by modules only through
-- ctx.agents.context() (core's privileged connection), so the table is core-private: RLS forced with the tenant
-- policy, and no grant to one_app/anon/authenticated (table hardening).
create table if not exists one.agent_profiles (
  agent_id uuid primary key references one.principals(id) on delete cascade,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  instructions text not null default '' check (length(instructions) <= 8000),
  notes jsonb not null default '[]'::jsonb check (jsonb_typeof(notes) = 'array' and jsonb_array_length(notes) <= 20),
  file_ids uuid[] not null default '{}' check (cardinality(file_ids) <= 20),
  allowed_modules text[],
  paused_at timestamptz,
  paused_by uuid references one.principals(id) on delete set null,
  updated_at timestamptz not null default now(),
  updated_by uuid references one.principals(id) on delete set null
);
create index if not exists agent_profiles_ws on one.agent_profiles (workspace_id);
-- AI team list: last activity per agent.
create index if not exists audit_ws_actor_at on one.audit_log (workspace_id, actor_id, at desc);
select one.harden('one', 'agent_profiles');
revoke all on one.agent_profiles from one_app;

-- Self-test (table hardening): neither anon nor one_app can read it.
do $$
begin
  if has_table_privilege('anon', 'one.agent_profiles', 'select') then raise exception 'SECURITY SELF-TEST FAILED: anon can select one.agent_profiles'; end if;
  if has_table_privilege('one_app', 'one.agent_profiles', 'select') then raise exception 'SECURITY SELF-TEST FAILED: one_app can select one.agent_profiles'; end if;
end $$;
