-- @one/messaging v1 schema. Every table: workspace_id tenant column + one.harden (RLS forced, tenant policy,
-- no anon/authenticated/public grants). Principal ids are stored without FK (users + agents live in core).
create schema if not exists one_messaging;
select one.harden_schema('one_messaging');

-- Channels: public, private, direct (2 people) and group direct (3-10 people).
create table if not exists one_messaging.channels (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  kind text not null check (kind in ('public','private','dm','group_dm')),
  name text,
  slug text,
  topic text not null default '',
  description text not null default '',
  dm_key text,
  is_default boolean not null default false,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  last_seq bigint not null default 0,
  last_message_at timestamptz,
  check ((kind in ('public','private') and name is not null and slug is not null and dm_key is null)
      or (kind in ('dm','group_dm') and dm_key is not null and slug is null))
);
create unique index if not exists channels_slug_uq on one_messaging.channels (workspace_id, slug) where slug is not null;
create unique index if not exists channels_dm_uq on one_messaging.channels (workspace_id, dm_key) where dm_key is not null;
create index if not exists channels_ws_kind on one_messaging.channels (workspace_id, kind, last_message_at desc);
select one.harden('one_messaging', 'channels');

create table if not exists one_messaging.channel_members (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  principal_id uuid not null,
  role text not null default 'member' check (role in ('owner','member')),
  joined_at timestamptz not null default now(),
  last_read_seq bigint not null default 0,
  notify text not null default 'mentions' check (notify in ('all','mentions','none')),
  muted boolean not null default false,
  starred boolean not null default false,
  primary key (channel_id, principal_id)
);
create index if not exists channel_members_principal on one_messaging.channel_members (workspace_id, principal_id);
select one.harden('one_messaging', 'channel_members');

create table if not exists one_messaging.messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  seq bigint not null,
  thread_root_id uuid references one_messaging.messages(id) on delete cascade,
  also_in_channel boolean not null default false,
  author_id uuid not null,
  kind text not null default 'user' check (kind in ('user','system','card')),
  body text not null default '',
  body_tsv tsvector generated always as (to_tsvector('simple', coalesce(body, ''))) stored,
  mentions uuid[] not null default '{}',
  mention_flags text[] not null default '{}',
  card jsonb,
  unfurls jsonb,
  unfurl_disabled boolean not null default false,
  reply_count int not null default 0,
  last_reply_at timestamptz,
  reply_participants uuid[] not null default '{}',
  edited_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (channel_id, seq)
);
create index if not exists messages_channel_feed on one_messaging.messages (workspace_id, channel_id, seq desc) where thread_root_id is null or also_in_channel;
create index if not exists messages_thread on one_messaging.messages (workspace_id, thread_root_id, seq) where thread_root_id is not null;
create index if not exists messages_tsv on one_messaging.messages using gin (body_tsv);
create index if not exists messages_mentions on one_messaging.messages using gin (mentions);
create index if not exists messages_author on one_messaging.messages (workspace_id, author_id, created_at desc);
select one.harden('one_messaging', 'messages');

create table if not exists one_messaging.thread_follows (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  root_id uuid not null references one_messaging.messages(id) on delete cascade,
  principal_id uuid not null,
  following boolean not null default true,
  last_read_seq bigint not null default 0,
  primary key (root_id, principal_id)
);
create index if not exists thread_follows_principal on one_messaging.thread_follows (workspace_id, principal_id) where following;
select one.harden('one_messaging', 'thread_follows');

create table if not exists one_messaging.reactions (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  message_id uuid not null references one_messaging.messages(id) on delete cascade,
  principal_id uuid not null,
  emoji text not null check (char_length(emoji) between 1 and 32),
  created_at timestamptz not null default now(),
  primary key (message_id, principal_id, emoji)
);
create index if not exists reactions_ws on one_messaging.reactions (workspace_id, message_id);
select one.harden('one_messaging', 'reactions');

create table if not exists one_messaging.attachments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  message_id uuid references one_messaging.messages(id) on delete cascade,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  file_id uuid not null,
  name text not null,
  content_type text not null,
  size_bytes bigint not null,
  uploaded_by uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists attachments_message on one_messaging.attachments (workspace_id, message_id);
create index if not exists attachments_channel on one_messaging.attachments (workspace_id, channel_id, created_at desc);
select one.harden('one_messaging', 'attachments');

create table if not exists one_messaging.pins (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  message_id uuid not null references one_messaging.messages(id) on delete cascade,
  pinned_by uuid not null,
  pinned_at timestamptz not null default now(),
  primary key (channel_id, message_id)
);
create index if not exists pins_ws on one_messaging.pins (workspace_id, channel_id, pinned_at desc);
select one.harden('one_messaging', 'pins');

create table if not exists one_messaging.presence (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  principal_id uuid not null,
  last_active_at timestamptz,
  status_text text,
  status_emoji text,
  status_expires_at timestamptz,
  primary key (workspace_id, principal_id)
);
select one.harden('one_messaging', 'presence');

-- Channel feeds: post a live card into a channel when another app reports an event.
create table if not exists one_messaging.channel_feeds (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  event_type text not null,
  paused boolean not null default false,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (channel_id, event_type)
);
create index if not exists channel_feeds_event on one_messaging.channel_feeds (workspace_id, event_type);
select one.harden('one_messaging', 'channel_feeds');

-- Dedupe of delivered events (handlers are at-least-once).
create table if not exists one_messaging.processed_events (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  event_id uuid not null,
  sub_id text not null,
  processed_at timestamptz not null default now(),
  primary key (workspace_id, event_id, sub_id)
);
select one.harden('one_messaging', 'processed_events');

create table if not exists one_messaging.unfurl_cache (
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  url_hash text not null,
  url text not null,
  title text,
  description text,
  image_url text,
  site_name text,
  ok boolean not null default false,
  fetched_at timestamptz not null default now(),
  primary key (workspace_id, url_hash)
);
select one.harden('one_messaging', 'unfurl_cache');

-- Agent replies: UI state for "working / actions taken / waiting for confirmation". Core's audit log is the record.
create table if not exists one_messaging.agent_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  agent_id uuid not null,
  requested_by uuid not null,
  channel_id uuid not null references one_messaging.channels(id) on delete cascade,
  trigger_message_id uuid not null references one_messaging.messages(id) on delete cascade,
  thread_root_id uuid not null,
  kind text not null default 'reply' check (kind in ('reply')),
  status text not null default 'queued' check (status in ('queued','running','done','failed','awaiting_confirmation')),
  steps jsonb not null default '[]',
  pending_tool jsonb,
  reply_message_id uuid,
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists agent_runs_trigger on one_messaging.agent_runs (workspace_id, trigger_message_id);
create index if not exists agent_runs_thread on one_messaging.agent_runs (workspace_id, thread_root_id);
select one.harden('one_messaging', 'agent_runs');
