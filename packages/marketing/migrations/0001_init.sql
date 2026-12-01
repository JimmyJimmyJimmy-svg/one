-- @one/marketing v1 schema. Every table: workspace_id + one.harden() (RLS, tenant policy, no anon/authenticated).
-- Emails are stored lowercased (normalizeEmail in the domain layer); no citext extension needed.
create schema if not exists one_marketing;
select one.harden_schema('one_marketing');

-- ───────────── plan ─────────────
create table if not exists one_marketing.strategies (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  title text not null,
  goal text not null default '',
  period_start date,
  period_end date,
  status text not null default 'active' check (status in ('active','archived')),
  owner_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists strategies_ws on one_marketing.strategies (workspace_id, status, created_at desc);
select one.harden('one_marketing', 'strategies');

create table if not exists one_marketing.hypotheses (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  strategy_id uuid not null references one_marketing.strategies(id) on delete cascade,
  statement text not null,
  metric_key text not null check (metric_key in ('visits','unique_visitors','submissions','form_conversion_rate','email_open_rate','email_click_rate','unsubscribe_rate','leads','deals_won','custom')),
  metric_scope jsonb not null default '{}'::jsonb,   -- { scopeType: 'campaign'|'page'|'site'|'send', scopeIds: [] }
  baseline numeric,
  target numeric not null,
  current numeric,
  sample_size integer not null default 0,
  status text not null default 'proposed' check (status in ('proposed','running','validated','invalidated','paused')),
  started_at timestamptz,
  decided_at timestamptz,
  decision_note text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists hypotheses_ws on one_marketing.hypotheses (workspace_id, strategy_id);
create index if not exists hypotheses_status on one_marketing.hypotheses (workspace_id, status);
select one.harden('one_marketing', 'hypotheses');

create table if not exists one_marketing.campaigns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  strategy_id uuid references one_marketing.strategies(id) on delete set null,
  hypothesis_id uuid references one_marketing.hypotheses(id) on delete set null,
  status text not null default 'draft' check (status in ('draft','active','completed','archived')),
  starts_at timestamptz,
  ends_at timestamptz,
  utm_campaign text not null,
  channels text[] not null default '{}',
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, utm_campaign)
);
create index if not exists campaigns_ws on one_marketing.campaigns (workspace_id, status, created_at desc);
select one.harden('one_marketing', 'campaigns');

create table if not exists one_marketing.assets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  kind text not null check (kind in ('copy','ad','image','email_snippet')),
  title text not null,
  body jsonb not null default '{}'::jsonb,           -- { headline, primary, cta, notes }
  file_id uuid,                                       -- core files (image assets)
  source text not null default 'manual' check (source in ('manual','ai')),
  ai_feature text,
  status text not null default 'draft' check (status in ('draft','approved')),
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists assets_ws on one_marketing.assets (workspace_id, campaign_id);
create index if not exists assets_kind on one_marketing.assets (workspace_id, kind);
select one.harden('one_marketing', 'assets');

create table if not exists one_marketing.calendar_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  asset_id uuid references one_marketing.assets(id) on delete set null,
  ref_type text check (ref_type in ('send','page','sequence')),
  ref_id uuid,
  channel text not null default 'other' check (channel in ('email','web','social','ads','other')),
  title text not null,
  notes text not null default '',
  scheduled_at timestamptz not null,
  status text not null default 'planned' check (status in ('planned','ready','done','skipped')),
  assignee_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists calendar_ws on one_marketing.calendar_items (workspace_id, scheduled_at);
select one.harden('one_marketing', 'calendar_items');

-- ───────────── audience ─────────────
create table if not exists one_marketing.contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  crm_contact_id text,
  email text not null check (email = lower(email)),
  name text,
  consent text not null default 'pending' check (consent in ('subscribed','unsubscribed','bounced','complained','pending')),
  consent_basis text check (consent_basis in ('express','implied','imported')),
  consent_source text,
  consent_at timestamptz,
  unsubscribed_at timestamptz,
  tags text[] not null default '{}',
  attrs jsonb not null default '{}'::jsonb,
  first_utm jsonb,
  last_engaged_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, email)
);
create unique index if not exists contacts_crm on one_marketing.contacts (workspace_id, crm_contact_id) where crm_contact_id is not null;
create index if not exists contacts_tags on one_marketing.contacts using gin (tags);
create index if not exists contacts_consent on one_marketing.contacts (workspace_id, consent);
select one.harden('one_marketing', 'contacts');

create table if not exists one_marketing.segments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('static','rule')),
  rule jsonb,
  system_key text,                                    -- 'all_subscribed' | 'customers' for seeded segments
  member_count_cache integer not null default 0,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists segments_ws on one_marketing.segments (workspace_id);
create unique index if not exists segments_system on one_marketing.segments (workspace_id, system_key) where system_key is not null;
select one.harden('one_marketing', 'segments');

create table if not exists one_marketing.segment_members (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  segment_id uuid not null references one_marketing.segments(id) on delete cascade,
  contact_id uuid not null references one_marketing.contacts(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (segment_id, contact_id)
);
create index if not exists segment_members_contact on one_marketing.segment_members (workspace_id, contact_id);
select one.harden('one_marketing', 'segment_members');

-- ───────────── email ─────────────
create table if not exists one_marketing.email_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  subject text not null default '',
  preheader text not null default '',
  blocks jsonb not null default '[]'::jsonb,
  from_name text,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists templates_ws on one_marketing.email_templates (workspace_id, updated_at desc);
select one.harden('one_marketing', 'email_templates');

create table if not exists one_marketing.email_sends (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  template_id uuid references one_marketing.email_templates(id) on delete restrict,
  segment_id uuid references one_marketing.segments(id) on delete restrict,
  subject_override text,
  status text not null default 'draft' check (status in ('draft','scheduled','sending','sent','cancelled')),
  scheduled_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  counts jsonb not null default '{}'::jsonb,          -- { queued, sent, suppressed, failed }
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sends_ws on one_marketing.email_sends (workspace_id, status, scheduled_at);
select one.harden('one_marketing', 'email_sends');

create table if not exists one_marketing.sequences (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  trigger jsonb not null default '{"type":"manual"}'::jsonb,
  exit_on text[] not null default '{unsubscribed}',
  status text not null default 'draft' check (status in ('draft','active','paused')),
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sequences_ws on one_marketing.sequences (workspace_id, status);
select one.harden('one_marketing', 'sequences');

create table if not exists one_marketing.sequence_steps (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sequence_id uuid not null references one_marketing.sequences(id) on delete cascade,
  position integer not null,
  delay_minutes integer not null default 0 check (delay_minutes >= 0),
  template_id uuid not null references one_marketing.email_templates(id) on delete restrict,
  unique (sequence_id, position) deferrable initially deferred
);
create index if not exists steps_ws on one_marketing.sequence_steps (workspace_id, sequence_id);
select one.harden('one_marketing', 'sequence_steps');

create table if not exists one_marketing.enrollments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  sequence_id uuid not null references one_marketing.sequences(id) on delete cascade,
  contact_id uuid not null references one_marketing.contacts(id) on delete cascade,
  sent_step_ids uuid[] not null default '{}',
  next_run_at timestamptz,
  status text not null default 'active' check (status in ('active','completed','exited')),
  exit_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (sequence_id, contact_id)
);
create index if not exists enrollments_due on one_marketing.enrollments (workspace_id, status, next_run_at);
select one.harden('one_marketing', 'enrollments');

create table if not exists one_marketing.messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  contact_id uuid references one_marketing.contacts(id) on delete set null,
  send_id uuid references one_marketing.email_sends(id) on delete set null,
  enrollment_id uuid references one_marketing.enrollments(id) on delete set null,
  step_id uuid,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  to_email text,                                       -- nulled on contact deletion
  subject text not null,
  links text[] not null default '{}',                  -- render.trackableLinks(): click token index -> url
  provider_message_id text,
  status text not null default 'queued' check (status in ('queued','sent','delivered','bounced','failed','suppressed')),
  status_reason text,
  sent_at timestamptz,
  opened_at timestamptz,
  open_count integer not null default 0,
  first_click_at timestamptz,
  click_count integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists messages_send on one_marketing.messages (workspace_id, send_id);
create index if not exists messages_contact on one_marketing.messages (workspace_id, contact_id);
create unique index if not exists messages_send_contact on one_marketing.messages (send_id, contact_id) where send_id is not null and contact_id is not null;
create unique index if not exists messages_step_contact on one_marketing.messages (enrollment_id, step_id) where enrollment_id is not null;
select one.harden('one_marketing', 'messages');

-- ───────────── sites ─────────────
create table if not exists one_marketing.sites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  slug text not null,
  status text not null default 'draft' check (status in ('draft','published')),
  theme jsonb not null default '{}'::jsonb,
  nav jsonb not null default '[]'::jsonb,
  footer_text text not null default '',
  noindex boolean not null default true,
  published_at timestamptz,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, slug)
);
select one.harden('one_marketing', 'sites');

create table if not exists one_marketing.forms (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  name text not null,
  fields jsonb not null,
  submit_label text not null default 'Send',
  success_message text not null default 'Thanks! We will be in touch soon.',
  consent_label text,
  add_to_segment_id uuid references one_marketing.segments(id) on delete set null,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists forms_ws on one_marketing.forms (workspace_id);
select one.harden('one_marketing', 'forms');

create table if not exists one_marketing.pages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  site_id uuid not null references one_marketing.sites(id) on delete cascade,
  kind text not null default 'page' check (kind in ('page','landing')),
  path text not null,
  title text not null,
  meta_description text,
  og_image_file_id uuid,
  draft_blocks jsonb not null default '[]'::jsonb,
  published_blocks jsonb,
  status text not null default 'draft' check (status in ('draft','published','unpublished')),
  published_at timestamptz,
  campaign_id uuid references one_marketing.campaigns(id) on delete set null,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (site_id, path)
);
create index if not exists pages_ws on one_marketing.pages (workspace_id, site_id);
create index if not exists pages_campaign on one_marketing.pages (workspace_id, campaign_id);
select one.harden('one_marketing', 'pages');

create table if not exists one_marketing.form_submissions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  form_id uuid not null references one_marketing.forms(id) on delete cascade,
  page_id uuid references one_marketing.pages(id) on delete set null,
  contact_id uuid references one_marketing.contacts(id) on delete set null,
  data jsonb not null,
  consent_given boolean not null default false,
  utm jsonb not null default '{}'::jsonb,
  referrer text,
  visitor_hash text,
  created_at timestamptz not null default now()
);
create index if not exists submissions_ws on one_marketing.form_submissions (workspace_id, form_id, created_at desc);
select one.harden('one_marketing', 'form_submissions');

-- ───────────── analytics ─────────────
create table if not exists one_marketing.analytics_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null check (kind in ('pageview','form_submit','email_open','email_click','unsubscribe')),
  site_id uuid,
  page_id uuid,
  campaign_id uuid,
  send_id uuid,
  message_id uuid,
  contact_id uuid,
  visitor_hash text,
  utm jsonb not null default '{}'::jsonb,
  path text,
  occurred_at timestamptz not null default now()
);
create index if not exists events_kind on one_marketing.analytics_events (workspace_id, kind, occurred_at);
create index if not exists events_campaign on one_marketing.analytics_events (workspace_id, campaign_id, occurred_at);
create index if not exists events_page on one_marketing.analytics_events (workspace_id, page_id, occurred_at);
select one.harden('one_marketing', 'analytics_events');

create table if not exists one_marketing.daily_stats (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  day date not null,
  scope_type text not null check (scope_type in ('site','page','campaign','send')),
  scope_id uuid not null,
  visits integer not null default 0,
  unique_visitors integer not null default 0,
  submissions integer not null default 0,
  opens integer not null default 0,
  clicks integer not null default 0,
  unsubscribes integer not null default 0,
  delivered integer not null default 0,
  primary key (workspace_id, day, scope_type, scope_id)
);
select one.harden('one_marketing', 'daily_stats');

-- Inbound event dedupe (handlers are at-least-once; idempotent on event id).
create table if not exists one_marketing.processed_events (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  subscription_id text not null,
  event_id uuid not null,
  processed_at timestamptz not null default now(),
  primary key (workspace_id, subscription_id, event_id)
);
select one.harden('one_marketing', 'processed_events');
