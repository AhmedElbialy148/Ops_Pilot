-- Apps of the owner that send their logs with a key: the key, limits on what they may send, and the hourly job that
-- deletes what has expired.

alter table public.projects
  -- The start of the key, to recognise it. The key itself is never stored, only its SHA-256 hash.
  add column key_prefix text,
  add column key_created_at timestamptz,
  -- When a batch with logs last arrived.
  add column last_log_at timestamptz,
  add constraint keys_are_described check (
    (key_hash is null) = (key_prefix is null) and (key_hash is null) = (key_created_at is null)),
  add constraint only_real_projects_have_a_key check (kind = 'real' or key_hash is null),
  add constraint rule_within_limits check (error_threshold <= 1000 and window_minutes <= 60);

-- What each project sent in a day (UTC). Limits what one app can store.
create table public.intake_days (
  workspace_id uuid not null,
  project_id uuid not null,
  day date not null,
  logs int not null default 0,
  -- Of level error or fatal, among the logs.
  errors int not null default 0,
  changes int not null default 0,
  -- An estimate of the space they take.
  bytes bigint not null default 0,
  primary key (project_id, day),
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade
);

-- Requests with a project's key in the current minute. A table of its own, so that counting never waits for a batch
-- that is being stored.
create table public.intake_minutes (
  project_id uuid primary key,
  workspace_id uuid not null,
  started_at timestamptz not null,
  requests int not null,
  -- The last time that something was refused, and the limit that did it, so that the owner can be told.
  refused_at timestamptz,
  refusal text check (refusal in ('minute', 'day', 'space')),
  foreign key (workspace_id, project_id) references public.projects (workspace_id, id) on delete cascade
);

alter table public.intake_days enable row level security;
alter table public.intake_minutes enable row level security;
create policy "server only" on public.intake_days to anon, authenticated using (false);
create policy "server only" on public.intake_minutes to anon, authenticated using (false);

-- Finds the project of a key and counts one request, whatever its body turns out to be. No row for an unknown key.
-- `wait` is null when the request may go on, and otherwise the seconds until the next one may.
create function private.admit_request(given_hash text, per_minute int, out project uuid, out wait int) returns setof record
language sql set search_path = ''
as $$
  insert into public.intake_minutes as m (project_id, workspace_id, started_at, requests)
  select p.id, p.workspace_id, clock_timestamp(), 1 from public.projects p where p.key_hash = given_hash
  on conflict (project_id) do update set
    started_at = case when m.started_at <= clock_timestamp() - interval '1 minute' then clock_timestamp() else m.started_at end,
    -- Stops one above the limit, which is enough to know.
    requests = case when m.started_at <= clock_timestamp() - interval '1 minute' then 1 else least(m.requests, per_minute) + 1 end,
    refused_at = case when m.started_at > clock_timestamp() - interval '1 minute' and m.requests >= per_minute then clock_timestamp() else m.refused_at end,
    refusal = case when m.started_at > clock_timestamp() - interval '1 minute' and m.requests >= per_minute then 'minute' else m.refusal end
  returning m.project_id, case when m.requests > per_minute
    then greatest(1, ceil(extract(epoch from m.started_at + interval '1 minute' - clock_timestamp())))::int end
$$;

-- As before, and now with the limits of a connected app. The demo shop passes none.
--   only_key   the hash of the key that the request came with. Checked while the project is locked, so that a key which
--              was replaced or revoked meanwhile stores nothing.
--   max_logs   logs in one day (UTC). Fails with OP001.
--   max_bytes  space for everything that the project keeps, estimated. Fails with OP002.
drop function private.store_batch(uuid, text, jsonb, jsonb);
create function private.store_batch(
  target_project uuid, new_batch text, new_logs jsonb, new_changes jsonb,
  only_key text default null, max_logs int default null, max_bytes bigint default null,
  out duplicate boolean, out stored int, out opened uuid[]
)
language plpgsql set search_path = ''
as $$
declare
  project public.projects;
  arrived timestamptz;
  today date;
  used record;
  -- The text as JSON, and a little more, which is slightly above what a row and its indexes take.
  size bigint := octet_length(new_logs::text) + octet_length(new_changes::text)
    + 100 * (jsonb_array_length(new_logs) + jsonb_array_length(new_changes));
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
  if only_key is not null and project.key_hash is distinct from only_key then
    raise exception 'the key is no longer valid' using errcode = 'no_data_found';
  end if;
  -- Read after the wait for the lock, so arrival times follow the order in which batches are stored.
  arrived := clock_timestamp();
  today := (arrived at time zone 'utc')::date;

  insert into public.intake_batches (workspace_id, project_id, batch_id, received_at)
  values (project.workspace_id, project.id, new_batch, arrived)
  on conflict do nothing;
  if not found then
    duplicate := true;
    return;
  end if;

  -- Before anything large is written: a batch that is undone still takes space for a while.
  if max_logs is not null or max_bytes is not null then
    select coalesce(sum(d.logs) filter (where d.day = today), 0) as logs, coalesce(sum(d.bytes), 0) as bytes into used
    from public.intake_days d
    where d.project_id = project.id and d.day >= today - coalesce(project.log_retention_days, 30);
    if jsonb_array_length(new_logs) > 0 and used.logs + jsonb_array_length(new_logs) > max_logs then
      raise exception 'too many logs in one day' using errcode = 'OP001';
    elsif used.bytes + size > max_bytes then
      raise exception 'the project is full' using errcode = 'OP002';
    end if;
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

  -- The project is locked for this batch already, so neither of these makes anyone wait longer.
  insert into public.intake_days as d (workspace_id, project_id, day, logs, errors, changes, bytes)
  values (project.workspace_id, project.id, today, jsonb_array_length(new_logs),
          (select count(*) from jsonb_array_elements(new_logs) as list (item) where item ->> 'level' in ('error', 'fatal')),
          jsonb_array_length(new_changes), size)
  on conflict (project_id, day) do update set
    logs = d.logs + excluded.logs, errors = d.errors + excluded.errors, changes = d.changes + excluded.changes,
    bytes = d.bytes + excluded.bytes;
  if jsonb_array_length(new_logs) > 0 then
    update public.projects set last_log_at = arrived where id = project.id;
  end if;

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

-- Deletes a real project with everything it owns, agent checkpoints included. False when there is no such project in
-- the workspace. Locks in the usual order: workspace, project, then the order of the workspace's tickets, as moving or
-- creating a ticket does. Without that last one, a move and this deletion could each hold a ticket that the other needs.
-- It comes after the project, because private.create_ticket asks for it while it holds the project.
-- Every write for a run holds a shared lock on its project (private.lock_run), so the ones under way finish first and
-- later ones find no run.
create function private.delete_project(target_workspace uuid, target_project uuid) returns boolean
language plpgsql set search_path = ''
as $$
begin
  perform 1 from public.workspaces where id = target_workspace for key share;
  perform 1 from public.projects
  where workspace_id = target_workspace and id = target_project and kind = 'real' for update;
  if not found then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ticket_number:' || target_workspace, 0));
  perform private.delete_checkpoints('ws:' || r.workspace_id || '/run:' || r.id)
  from public.runs r
  join public.investigations v on v.id = r.investigation_id
  join public.incidents i on i.id = v.incident_id
  where i.workspace_id = target_workspace and i.project_id = target_project;
  delete from public.projects where workspace_id = target_workspace and id = target_project;
  return true;
end
$$;

-- Deletes up to batch_size rows of one project that arrived before a time, and says how many. Skips rows that someone
-- else has locked, so it waits for nobody. The table must have project_id and received_at.
create function private.delete_older(target_table text, target_project uuid, before timestamptz, batch_size int) returns int
language plpgsql set search_path = ''
as $$
declare
  deleted int;
begin
  execute format(
    'delete from public.%1$I where ctid = any (array(
       select ctid from public.%1$I where project_id = $1 and received_at < $2 limit $3 for update skip locked))',
    target_table) using target_project, before, batch_size;
  get diagnostics deleted = row_count;
  return deleted;
end
$$;

-- Deletes what has expired, by the time of arrival. Evidence that an investigation copied stays. Batch IDs of demo
-- projects stay too: they count towards the limit of failures of a guest.
-- A procedure that commits after each small batch, so no lock is held for long and intake goes on meanwhile.
-- Without "set search_path", which would forbid the commit. Every name below has its schema.
create procedure private.delete_expired_data(batch_size int default 5000)
language plpgsql
as $$
declare
  job record;
  deleted int;
begin
  for job in
    select p.id as project_id, t.name as table_name, clock_timestamp() - t.keep as before
    from public.projects p
    join public.workspaces w on w.id = p.workspace_id
    cross join lateral (values
      ('log_events', case when p.kind = 'real' then make_interval(days => p.log_retention_days)
                          when w.kind = 'owner' then interval '7 days' end),
      ('change_events', case when p.kind = 'real' then make_interval(days => p.log_retention_days) end),
      ('intake_batches', case when p.kind = 'real' then interval '7 days' end)
    ) t (name, keep)
    where t.keep is not null
  loop
    loop
      begin
        deleted := private.delete_older(job.table_name, job.project_id, job.before, batch_size);
      exception when others then
        raise warning 'expired rows of % could not be deleted: %', job.table_name, sqlerrm;
        deleted := 0;
      end;
      commit;
      exit when deleted < batch_size;
    end loop;
  end loop;
  -- Longer than any project keeps its logs.
  delete from public.intake_days where day < (clock_timestamp() at time zone 'utc')::date - 31;
  commit;
end
$$;

-- Everything that has to happen every hour. A later migration that adds work replaces this procedure and leaves the
-- schedule as it is. Call it outside a transaction: `call private.run_hourly_jobs()`.
create procedure private.run_hourly_jobs()
language plpgsql
as $$
begin
  call private.delete_expired_data();
end
$$;
revoke execute on procedure private.delete_expired_data(int) from public;
revoke execute on procedure private.run_hourly_jobs() from public;

-- pg_cron comes with Supabase. Without it, the rest of this migration still applies, and something else has to call the
-- procedure every hour (README.md, "Host it").
do $$
begin
  if not exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_cron') then
    raise warning 'pg_cron is missing, so expired logs are not deleted by themselves';
    return;
  end if;
  create extension if not exists pg_cron;
  perform cron.schedule('opspilot-hourly', '7 * * * *', 'call private.run_hourly_jobs()');
exception when others then
  raise warning 'the hourly job could not be scheduled: %', sqlerrm;
end
$$;
