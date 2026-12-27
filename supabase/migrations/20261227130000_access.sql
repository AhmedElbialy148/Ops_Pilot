-- Workspaces, who may enter them, and the isolation pattern every later table follows.
--
-- For each new table:
--   1. enable row level security;
--   2. readable by members: grant select (listing columns if any are secret) to authenticated, and add
--      a select policy that uses private.my_workspace_ids();
--   3. used by the server only: add a policy "server only" ... using (false), and no grant.
-- Never grant a browser role insert, update or delete. tests/access/isolation.db.test.ts checks all of this.

-- Supabase gives browser roles full rights on new objects by default. Remove that for this and later migrations.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
alter default privileges for role postgres revoke execute on functions from public;

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('guest', 'owner')),
  expires_at timestamptz,
  runs_used int not null default 0 check (runs_used >= 0),
  embedded_searches_used int not null default 0 check (embedded_searches_used >= 0),
  created_at timestamptz not null default now(),
  constraint only_guests_expire check ((kind = 'guest') = (expires_at is not null))
);
create index workspaces_guest_expiry on public.workspaces (expires_at) where kind = 'guest';

create table public.memberships (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  -- One workspace per person, so a session always leads to the same one.
  user_id uuid not null unique references auth.users (id) on delete cascade,
  role text not null check (role in ('guest', 'owner')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (length(name) between 1 and 100),
  kind text not null check (kind in ('demo', 'real')),
  key_hash text unique,
  log_retention_days int,
  ai_allowed boolean not null default false,
  ai_consent_provider text,
  error_threshold int not null default 10 check (error_threshold > 0),
  window_minutes int not null default 5 check (window_minutes > 0),
  created_at timestamptz not null default now(),
  unique (workspace_id, name),
  -- Lets child tables reference (workspace_id, project_id), so a row cannot point into another workspace.
  unique (workspace_id, id),
  -- "is not null" matters: a check that evaluates to null passes.
  constraint real_projects_choose_retention
    check (kind = 'demo' or (log_retention_days is not null and log_retention_days between 1 and 30))
);

create table public.audit_events (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  actor_id uuid,
  action text not null,
  created_at timestamptz not null default now()
);
create index audit_events_by_workspace on public.audit_events (workspace_id, created_at);

create table public.guest_creation_attempts (
  id bigint generated always as identity primary key,
  address_hash text not null,
  created_at timestamptz not null default now()
);
create index guest_creation_attempts_by_address on public.guest_creation_attempts (address_hash, created_at);

-- Not exposed through Supabase's API.
create schema private;
grant usage on schema private to authenticated;

-- Runs as its owner, so reading memberships here does not re-enter the policy on memberships.
create function private.my_workspace_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.workspace_id
  from public.memberships m
  join public.workspaces w on w.id = m.workspace_id
  where m.user_id = (select auth.uid())
    and (w.expires_at is null or w.expires_at > now())
$$;
grant execute on function private.my_workspace_ids() to authenticated;

-- Shared by the app (guests) and scripts/create-owner.mjs. Server only.
create function private.create_workspace(member_id uuid, member_kind text) returns public.workspaces
language plpgsql set search_path = ''
as $$
declare
  created public.workspaces;
begin
  insert into public.workspaces (kind, expires_at)
  values (member_kind, case when member_kind = 'guest' then now() + interval '24 hours' end)
  returning * into created;
  insert into public.memberships (workspace_id, user_id, role) values (created.id, member_id, member_kind);
  insert into public.projects (workspace_id, name, kind) values (created.id, 'Demo shop', 'demo');
  insert into public.audit_events (workspace_id, actor_id, action) values (created.id, member_id, 'workspace_created');
  return created;
end
$$;

alter table public.workspaces enable row level security;
alter table public.memberships enable row level security;
alter table public.projects enable row level security;
alter table public.audit_events enable row level security;
alter table public.guest_creation_attempts enable row level security;

create policy "members read" on public.workspaces for select to authenticated
  using (id in (select private.my_workspace_ids()));
create policy "members read" on public.memberships for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.projects for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "server only" on public.audit_events to anon, authenticated using (false);
create policy "server only" on public.guest_creation_attempts to anon, authenticated using (false);

grant select on public.workspaces, public.memberships to authenticated;
-- Everything except key_hash.
grant select (
  id, workspace_id, name, kind, log_retention_days, ai_allowed, ai_consent_provider,
  error_threshold, window_minutes, created_at
) on public.projects to authenticated;
