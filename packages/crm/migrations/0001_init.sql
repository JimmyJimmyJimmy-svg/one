-- @one/crm v1 schema. Every table: workspace_id tenant column (FK one.workspaces, cascade) + one.harden in this file
-- (RLS forced, tenant policy, no anon/authenticated/public grants — hardening rule). Principal ids stored without FK.
-- Money: bigint cents + text currency. Emails stored lower-cased by the app; uniqueness on lower(email).
create schema if not exists one_crm;
select one.harden_schema('one_crm');

-- ── Companies & contacts ─────────────────────────────────────────────────────────────────────────
create table if not exists one_crm.companies (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null check (length(name) between 1 and 200),
  domain text,
  industry text, size_band text, website text, phone text, address text, description text,
  owner_id uuid,
  custom jsonb not null default '{}',
  enrichment jsonb,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists companies_domain_uq on one_crm.companies (workspace_id, lower(domain)) where domain is not null and deleted_at is null;
create index if not exists companies_ws_name on one_crm.companies (workspace_id, lower(name)) where deleted_at is null;
create index if not exists companies_ws_owner on one_crm.companies (workspace_id, owner_id) where deleted_at is null;
select one.harden('one_crm', 'companies');

create table if not exists one_crm.contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  company_id uuid references one_crm.companies(id) on delete set null,
  first_name text, last_name text,
  email text check (email is null or email = lower(email)),
  phone text,
  telegram_username text, telegram_chat_id text,
  title text, timezone text,
  lifecycle text not null default 'lead' check (lifecycle in ('lead','prospect','customer','partner','other')),
  source text not null default 'manual' check (source in ('manual','import','form','api','agent','research')),
  owner_id uuid,
  consent_basis text check (consent_basis in ('express','implied','none')),
  consent_recorded_at timestamptz,
  email_opt_out_at timestamptz, sms_opt_out_at timestamptz, telegram_opt_out_at timestamptz,
  custom jsonb not null default '{}',
  enrichment jsonb,
  last_activity_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (coalesce(first_name, last_name, email, phone) is not null)
);
create unique index if not exists contacts_email_uq on one_crm.contacts (workspace_id, email) where email is not null and deleted_at is null;
create index if not exists contacts_ws_company on one_crm.contacts (workspace_id, company_id);
create index if not exists contacts_ws_owner on one_crm.contacts (workspace_id, owner_id, last_activity_at desc) where deleted_at is null;
create index if not exists contacts_ws_phone on one_crm.contacts (workspace_id, phone) where phone is not null;
create index if not exists contacts_ws_tg on one_crm.contacts (workspace_id, telegram_chat_id) where telegram_chat_id is not null;
select one.harden('one_crm', 'contacts');

-- Who knows whom (warm paths): team member -> contact, or contact -> contact.
create table if not exists one_crm.relationships (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  from_kind text not null check (from_kind in ('member','contact')),
  from_id uuid not null,
  to_contact_id uuid not null references one_crm.contacts(id) on delete cascade,
  kind text not null default 'knows' check (kind in ('knows','worked_with','introduced','family','investor','other')),
  strength smallint not null default 2 check (strength between 1 and 3),
  note text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  unique (workspace_id, from_kind, from_id, to_contact_id, kind)
);
create index if not exists relationships_ws_to on one_crm.relationships (workspace_id, to_contact_id);
select one.harden('one_crm', 'relationships');

-- ── Pipelines & deals ────────────────────────────────────────────────────────────────────────────
create table if not exists one_crm.pipelines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  position int not null default 0,
  is_default boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists pipelines_default_uq on one_crm.pipelines (workspace_id) where is_default;
select one.harden('one_crm', 'pipelines');

create table if not exists one_crm.stages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  pipeline_id uuid not null references one_crm.pipelines(id) on delete cascade,
  name text not null,
  position int not null,
  probability smallint not null default 0 check (probability between 0 and 100),
  kind text not null default 'open' check (kind in ('open','won','lost')),
  rot_days int check (rot_days is null or rot_days > 0),
  unique (pipeline_id, position) deferrable initially deferred
);
create index if not exists stages_ws_pipeline on one_crm.stages (workspace_id, pipeline_id, position);
select one.harden('one_crm', 'stages');

create table if not exists one_crm.deals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  pipeline_id uuid not null references one_crm.pipelines(id),
  stage_id uuid not null references one_crm.stages(id),
  title text not null check (length(title) between 1 and 200),
  amount_cents bigint check (amount_cents is null or amount_cents >= 0),
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  expected_close_on date,
  owner_id uuid,
  company_id uuid references one_crm.companies(id) on delete set null,
  primary_contact_id uuid references one_crm.contacts(id) on delete set null,
  status text not null default 'open' check (status in ('open','won','lost')),
  lost_reason text,
  board_position double precision not null default 0,
  stage_entered_at timestamptz not null default now(),
  closed_at timestamptz,
  custom jsonb not null default '{}',
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists deals_ws_board on one_crm.deals (workspace_id, pipeline_id, stage_id, board_position) where deleted_at is null;
create index if not exists deals_ws_status on one_crm.deals (workspace_id, status, closed_at);
create index if not exists deals_ws_owner on one_crm.deals (workspace_id, owner_id) where deleted_at is null;
create index if not exists deals_ws_company on one_crm.deals (workspace_id, company_id);
create index if not exists deals_ws_contact on one_crm.deals (workspace_id, primary_contact_id);
select one.harden('one_crm', 'deals');

create table if not exists one_crm.stage_history (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  deal_id uuid not null references one_crm.deals(id) on delete cascade,
  from_stage_id uuid,
  to_stage_id uuid not null,
  changed_by uuid,
  changed_at timestamptz not null default now()
);
create index if not exists stage_history_ws_at on one_crm.stage_history (workspace_id, changed_at);
create index if not exists stage_history_deal on one_crm.stage_history (workspace_id, deal_id, changed_at);
select one.harden('one_crm', 'stage_history');

-- ── Activities & tasks (tasks = activities with type 'task') ─────────────────────────────────────
create table if not exists one_crm.activities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  type text not null check (type in ('note','call','meeting','task','email','sms','telegram','stage_change','system')),
  subject text, body text,
  contact_id uuid references one_crm.contacts(id) on delete cascade,
  company_id uuid references one_crm.companies(id) on delete cascade,
  deal_id uuid references one_crm.deals(id) on delete cascade,
  message_id uuid,
  assignee_id uuid,
  due_at timestamptz, completed_at timestamptz, reminded_at timestamptz,
  occurred_at timestamptz not null default now(),
  meta jsonb,
  idempotency_key text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists activities_ws_contact on one_crm.activities (workspace_id, contact_id, occurred_at desc);
create index if not exists activities_ws_deal on one_crm.activities (workspace_id, deal_id, occurred_at desc);
create index if not exists activities_ws_company on one_crm.activities (workspace_id, company_id, occurred_at desc);
create index if not exists activities_ws_tasks on one_crm.activities (workspace_id, assignee_id, due_at) where type = 'task' and completed_at is null and deleted_at is null;
create unique index if not exists activities_idem_uq on one_crm.activities (workspace_id, idempotency_key) where idempotency_key is not null;
select one.harden('one_crm', 'activities');

-- ── Templates, sequences, enrollments, messages ──────────────────────────────────────────────────
create table if not exists one_crm.templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null check (kind in ('email','sms','telegram','agreement')),
  name text not null,
  subject text,
  body text not null,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);
create index if not exists templates_ws_kind on one_crm.templates (workspace_id, kind) where archived_at is null;
select one.harden('one_crm', 'templates');

create table if not exists one_crm.sequences (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  status text not null default 'draft' check (status in ('draft','active','paused','archived')),
  send_window jsonb not null default '{"days":[1,2,3,4,5],"start":"09:00","end":"17:00","tz":"contact"}',
  daily_cap int not null default 100 check (daily_cap >= 0),
  stop_on_reply boolean not null default true,
  sender_name text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
select one.harden('one_crm', 'sequences');

create table if not exists one_crm.sequence_steps (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sequence_id uuid not null references one_crm.sequences(id) on delete cascade,
  position int not null,
  channel text not null check (channel in ('email','sms','telegram','task')),
  delay_minutes int not null default 0 check (delay_minutes >= 0),
  template_id uuid references one_crm.templates(id) on delete set null,
  subject text,
  body text,
  unique (sequence_id, position) deferrable initially deferred
);
create index if not exists sequence_steps_ws on one_crm.sequence_steps (workspace_id, sequence_id, position);
select one.harden('one_crm', 'sequence_steps');

create table if not exists one_crm.enrollments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sequence_id uuid not null references one_crm.sequences(id) on delete cascade,
  contact_id uuid not null references one_crm.contacts(id) on delete cascade,
  deal_id uuid references one_crm.deals(id) on delete set null,
  status text not null default 'active' check (status in ('active','paused','completed','replied','bounced','unsubscribed','stopped','failed')),
  current_position int not null default 0,
  next_run_at timestamptz,
  reply_token text not null,
  last_message_id text,
  enrolled_by uuid default one.current_principal_id(),
  enrolled_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text
);
create unique index if not exists enrollments_token_uq on one_crm.enrollments (workspace_id, reply_token);
create unique index if not exists enrollments_live_uq on one_crm.enrollments (workspace_id, sequence_id, contact_id) where status in ('active','paused');
create index if not exists enrollments_due on one_crm.enrollments (workspace_id, next_run_at) where status = 'active';
create index if not exists enrollments_ws_contact on one_crm.enrollments (workspace_id, contact_id);
select one.harden('one_crm', 'enrollments');

create table if not exists one_crm.messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel text not null check (channel in ('email','sms','telegram')),
  direction text not null check (direction in ('out','in')),
  contact_id uuid references one_crm.contacts(id) on delete set null,
  deal_id uuid references one_crm.deals(id) on delete set null,
  enrollment_id uuid references one_crm.enrollments(id) on delete set null,
  step_position int,
  thread_key text,
  provider_message_id text,
  in_reply_to text,
  from_addr text, to_addr text, subject text, body_text text, body_html text,
  status text not null check (status in ('sent','suppressed','failed','bounced','received','blocked')),
  error text,
  sent_by uuid,
  sent_at timestamptz, received_at timestamptz,
  inbox_state text check (inbox_state in ('open','done','snoozed')),
  snoozed_until timestamptz,
  assignee_id uuid,
  classification text,
  idempotency_key text,
  created_at timestamptz not null default now()
);
create unique index if not exists messages_idem_uq on one_crm.messages (workspace_id, idempotency_key) where idempotency_key is not null;
create unique index if not exists messages_provider_uq on one_crm.messages (workspace_id, provider_message_id) where provider_message_id is not null;
create index if not exists messages_ws_contact on one_crm.messages (workspace_id, contact_id, created_at desc);
create index if not exists messages_ws_thread on one_crm.messages (workspace_id, thread_key, created_at);
create index if not exists messages_ws_inbox on one_crm.messages (workspace_id, inbox_state, received_at desc) where direction = 'in';
create index if not exists messages_ws_seq_day on one_crm.messages (workspace_id, enrollment_id, sent_at) where direction = 'out';
select one.harden('one_crm', 'messages');

-- ── Automations ──────────────────────────────────────────────────────────────────────────────────
create table if not exists one_crm.automations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  enabled boolean not null default false,
  trigger jsonb not null,
  conditions jsonb not null default '[]',
  actions jsonb not null,
  run_as uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists automations_ws_enabled on one_crm.automations (workspace_id) where enabled;
select one.harden('one_crm', 'automations');

create table if not exists one_crm.automation_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  automation_id uuid not null references one_crm.automations(id) on delete cascade,
  event_id text not null,
  depth smallint not null default 0,
  status text not null check (status in ('skipped','succeeded','failed')),
  detail jsonb,
  ran_at timestamptz not null default now(),
  unique (workspace_id, automation_id, event_id)
);
create index if not exists automation_runs_ws_at on one_crm.automation_runs (workspace_id, automation_id, ran_at desc);
select one.harden('one_crm', 'automation_runs');

-- ── Agreements & e-sign-lite ─────────────────────────────────────────────────────────────────────
create table if not exists one_crm.agreements (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  deal_id uuid references one_crm.deals(id) on delete set null,
  contact_id uuid references one_crm.contacts(id) on delete set null,
  template_id uuid references one_crm.templates(id) on delete set null,
  title text not null,
  body_md text not null,
  version int not null default 1,
  status text not null default 'draft' check (status in ('draft','sent','viewed','accepted','declined','void')),
  ai_drafted boolean not null default false,
  ai_review jsonb,
  legal_ack_by uuid, legal_ack_at timestamptz,
  sent_content_sha256 text, sent_at timestamptz, expires_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agreements_ws_deal on one_crm.agreements (workspace_id, deal_id);
create index if not exists agreements_ws_status on one_crm.agreements (workspace_id, status);
select one.harden('one_crm', 'agreements');

create table if not exists one_crm.agreement_signers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  agreement_id uuid not null references one_crm.agreements(id) on delete cascade,
  name text not null,
  email text not null check (email = lower(email)),
  viewed_at timestamptz, accepted_at timestamptz, declined_at timestamptz, decline_reason text,
  typed_signature text, accepted_content_sha256 text, ip text, user_agent text
);
create index if not exists agreement_signers_ws on one_crm.agreement_signers (workspace_id, agreement_id);
select one.harden('one_crm', 'agreement_signers');

-- ── Research (AI-gated producer; user accepts fields) ────────────────────────────────────────────
create table if not exists one_crm.research_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  target_kind text not null check (target_kind in ('contact','company')),
  target_id uuid not null,
  status text not null default 'done' check (status in ('done','failed')),
  method text,
  result jsonb, sources jsonb, error text,
  accepted_at timestamptz, accepted_by uuid,
  requested_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
create index if not exists research_jobs_ws_target on one_crm.research_jobs (workspace_id, target_kind, target_id, created_at desc);
select one.harden('one_crm', 'research_jobs');
