-- Tables for the HTML mail merge.
-- Run this once in the SQL Editor of the NEW Supabase project, not the main Stroke one.

create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,              -- id of the user in the main Stroke database
  action text not null,
  subject_template text,
  body_template text,
  cc_template text,
  csv_data jsonb,
  headers jsonb,
  layout jsonb,                       -- the mailer as built in the editor, so it can be reopened
  scheduled_at timestamptz,
  followup_delay_hours integer,
  followup_config jsonb,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

create table if not exists emails (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns (id) on delete cascade,
  user_id text not null,
  to_email text not null,
  cc_email text,
  subject text,
  body text,                          -- finished email; cleared one day after sending
  scheduled_at timestamptz not null,
  sent_at timestamptz,
  status text not null default 'pending',
  error text,
  thread_id text,
  rfc_message_id text,
  is_followup boolean not null default false,
  followup_data jsonb,
  created_at timestamptz not null default now()
);

create table if not exists email_assets (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  name text not null,
  key text not null,                  -- file name in Cloudflare R2
  url text not null,
  content_type text not null,
  size integer not null,
  created_at timestamptz not null default now()
);

create index if not exists campaigns_user_idx on campaigns (user_id, created_at desc);
create index if not exists emails_queue_idx on emails (status, scheduled_at);
create index if not exists emails_campaign_idx on emails (campaign_id, status);
create index if not exists emails_thread_idx on emails (user_id, thread_id);
create index if not exists email_assets_user_idx on email_assets (user_id, created_at desc);

-- Only the Stroke server, which uses the secret key, may touch these tables.
alter table campaigns enable row level security;
alter table emails enable row level security;
alter table email_assets enable row level security;
grant select, insert, update, delete on campaigns, emails, email_assets to service_role;
