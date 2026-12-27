-- Logs, change records and the incidents that open from them (ADR-004).

create table public.intake_batches (
  workspace_id uuid not null,
  project_id uuid not null,
  batch_id text not null check (length(batch_id) between 1 and 100),
  received_at timestamptz not null,
  primary key (project_id, batch_id),
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade
);

create table public.log_events (
  id bigint generated always as identity primary key,
  workspace_id uuid not null,
  project_id uuid not null,
  service text not null check (length(service) between 1 and 100),
  level text not null check (level in ('debug', 'info', 'warn', 'error', 'fatal')),
  message text not null,
  attributes jsonb not null default '{}',
  -- By the app's own clock, which can be wrong. Rules use received_at.
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade
);
create index log_events_recent_errors on public.log_events (project_id, service, received_at)
  where level in ('error', 'fatal');
create index log_events_by_time on public.log_events (project_id, service, occurred_at);

create table public.change_events (
  id bigint generated always as identity primary key,
  workspace_id uuid not null,
  project_id uuid not null,
  service text not null check (length(service) between 1 and 100),
  kind text not null check (kind in ('deploy', 'config', 'migration', 'other')),
  reference text not null,
  summary text not null,
  url text,
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade
);
create index change_events_by_time on public.change_events (project_id, occurred_at);

create table public.incidents (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  -- Counts up within a workspace.
  number int not null check (number > 0),
  service text not null,
  -- The service plus the rule, never the message: one failure can produce many messages.
  fingerprint text not null,
  -- critical: a fatal log is among those that opened it. high: only error logs.
  severity text not null check (severity in ('critical', 'high')),
  title text not null,
  status text not null default 'open' check (status in ('open', 'investigating', 'resolved', 'closed')),
  -- The rule as it was when it was broken. The project's settings can change later.
  error_threshold int not null,
  window_minutes int not null,
  previous_incident_id uuid,
  opened_at timestamptz not null,
  -- Kept when a resolved incident is closed; cleared when it is reopened.
  resolved_at timestamptz,
  closed_at timestamptz,
  unique (workspace_id, number),
  -- Lets child tables reference (workspace_id, incident_id).
  unique (workspace_id, id),
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, previous_incident_id) references public.incidents (workspace_id, id),
  constraint status_matches_times check (
    case status
      when 'resolved' then resolved_at is not null and closed_at is null
      when 'closed' then closed_at is not null
      else resolved_at is null and closed_at is null
    end
  )
);
create unique index incidents_one_active on public.incidents (project_id, fingerprint)
  where status in ('open', 'investigating');
create index incidents_by_fingerprint on public.incidents (project_id, fingerprint);
create index incidents_newest on public.incidents (workspace_id, opened_at desc, id desc);

create table public.incident_events (
  incident_id uuid not null,
  seq int not null check (seq > 0),
  workspace_id uuid not null,
  -- details: {errors, fatal} for opened and errors_added, {from, to} for status_changed.
  kind text not null check (kind in ('opened', 'errors_added', 'status_changed')),
  details jsonb not null default '{}',
  -- Null when OpsPilot did it.
  actor_id uuid,
  created_at timestamptz not null,
  primary key (incident_id, seq),
  foreign key (workspace_id, incident_id) references public.incidents (workspace_id, id) on delete cascade
);

-- Lock order, for every transaction that touches these tables: workspace, project, incident. Deleting a workspace
-- also locks it first, so nothing can deadlock with a deletion.
-- Every change of an incident's status must call this first, then lock and check the incident, and take its time from
-- clock_timestamp(). Without it, reopening an incident while a batch opens a new one would make the batch fail on
-- incidents_one_active, and errors could be counted on the wrong side of an incident's end.
create function private.lock_project(target_project uuid) returns public.projects
language plpgsql set search_path = ''
as $$
declare
  project public.projects;
begin
  -- The weakest lock that a deletion waits for. Batches of different projects, and updates of the workspace's
  -- counters, do not wait for each other.
  perform 1 from public.workspaces w
  where w.id = (select p.workspace_id from public.projects p where p.id = target_project)
  for key share;
  select * into project from public.projects where id = target_project for no key update;
  if not found then
    raise exception 'project not found' using errcode = 'no_data_found';
  end if;
  return project;
end
$$;

-- Stores one batch and applies the error rule in the same transaction. Server only; src/server/intake validates
-- and masks the input first.
-- Rule: at least error_threshold logs of level error or fatal from one service that arrived within window_minutes
-- and after the last incident for the same failure ended.
create function private.store_batch(
  target_project uuid, new_batch text, new_logs jsonb, new_changes jsonb,
  out duplicate boolean, out stored int, out opened uuid[]
)
language plpgsql set search_path = ''
as $$
declare
  project public.projects;
  arrived timestamptz;
  failing record;
  mark text;
  incident uuid;
  previous uuid;
  previous_end timestamptz;
  recent int;
  recent_fatal int;
begin
  duplicate := false;
  stored := 0;
  opened := '{}';

  -- One batch at a time per project. Otherwise two batches that reach the threshold only together would each count
  -- without the other, and open nothing.
  project := private.lock_project(target_project);
  -- Read after the wait for the lock, so arrival times follow the order in which batches are stored.
  arrived := clock_timestamp();

  insert into public.intake_batches (workspace_id, project_id, batch_id, received_at)
  values (project.workspace_id, project.id, new_batch, arrived)
  on conflict do nothing;
  if not found then
    duplicate := true;
    return;
  end if;

  insert into public.log_events
    (workspace_id, project_id, service, level, message, attributes, occurred_at, received_at)
  select project.workspace_id, project.id, item ->> 'service', item ->> 'level', item ->> 'message',
         coalesce(item -> 'attributes', '{}'), (item ->> 'timestamp')::timestamptz, arrived
  from jsonb_array_elements(new_logs) with ordinality as list (item, place)
  order by place;

  insert into public.change_events
    (workspace_id, project_id, service, kind, reference, summary, url, occurred_at, received_at)
  select project.workspace_id, project.id, item ->> 'service', item ->> 'kind', item ->> 'reference',
         item ->> 'summary', item ->> 'url', (item ->> 'timestamp')::timestamptz, arrived
  from jsonb_array_elements(new_changes) with ordinality as list (item, place)
  order by place;

  stored := jsonb_array_length(new_logs) + jsonb_array_length(new_changes);

  for failing in
    select item ->> 'service' as service, count(*)::int as errors,
           (count(*) filter (where item ->> 'level' = 'fatal'))::int as fatal
    from jsonb_array_elements(new_logs) as list (item)
    where item ->> 'level' in ('error', 'fatal')
    group by 1 order by 1
  loop
    mark := 'repeated_errors:' || failing.service;

    -- Locked, so its status cannot change while the event is added.
    select i.id into incident from public.incidents i
    where i.project_id = project.id and i.fingerprint = mark and i.status in ('open', 'investigating')
    for no key update;
    if found then
      insert into public.incident_events (workspace_id, incident_id, seq, kind, details, created_at)
      select project.workspace_id, incident, max(e.seq) + 1, 'errors_added',
             jsonb_build_object('errors', failing.errors, 'fatal', failing.fatal), arrived
      from public.incident_events e where e.incident_id = incident;
      continue;
    end if;

    -- An incident stops being active when it is resolved, even if someone closes it later.
    select i.id, coalesce(i.resolved_at, i.closed_at) into previous, previous_end
    from public.incidents i
    where i.project_id = project.id and i.fingerprint = mark
    order by 2 desc limit 1;

    select count(*), count(*) filter (where l.level = 'fatal') into recent, recent_fatal
    from public.log_events l
    where l.project_id = project.id and l.service = failing.service and l.level in ('error', 'fatal')
      -- greatest() ignores a null, so this also works for a first incident.
      and l.received_at > greatest(arrived - make_interval(mins => project.window_minutes), previous_end);
    continue when recent < project.error_threshold;

    -- Another project in this workspace could be taking a number at the same time. Not a stronger lock on the
    -- workspace row: asking for one here could deadlock with a waiting deletion.
    perform pg_advisory_xact_lock(hashtextextended('incident_number:' || project.workspace_id, 0));
    insert into public.incidents
      (workspace_id, project_id, number, service, fingerprint, severity, title, error_threshold, window_minutes,
       previous_incident_id, opened_at)
    values (
      project.workspace_id, project.id,
      (select coalesce(max(i.number), 0) + 1 from public.incidents i where i.workspace_id = project.workspace_id),
      failing.service, mark, case when recent_fatal > 0 then 'critical' else 'high' end,
      'Repeated errors in ' || failing.service, project.error_threshold, project.window_minutes, previous, arrived
    )
    returning id into incident;
    insert into public.incident_events (workspace_id, incident_id, seq, kind, details, created_at)
    values (project.workspace_id, incident, 1, 'opened',
            jsonb_build_object('errors', recent, 'fatal', recent_fatal), arrived);
    opened := opened || incident;
  end loop;
end
$$;

alter table public.intake_batches enable row level security;
alter table public.log_events enable row level security;
alter table public.change_events enable row level security;
alter table public.incidents enable row level security;
alter table public.incident_events enable row level security;

create policy "server only" on public.intake_batches to anon, authenticated using (false);
create policy "members read" on public.log_events for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.change_events for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.incidents for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.incident_events for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));

grant select on public.log_events, public.change_events, public.incidents, public.incident_events to authenticated;
