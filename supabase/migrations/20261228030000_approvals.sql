-- Proposed tickets, a person's decision about them, and the tickets that follow (ADR-002).
--
-- Lock order, for every transaction that touches these tables: workspace, project, incident, run, approval.
-- private.lock_run takes the first four.

create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  investigation_id uuid not null,
  -- One proposal for each run.
  run_id uuid not null unique,
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  -- Exactly what a person is shown, and what the ticket will say. Never changed.
  title text not null check (length(title) between 1 and 200),
  body text not null check (length(body) between 1 and 20000),
  -- Of title and body, as src/server/approvals/payload.ts computes it. A decision has to name it.
  payload_hash text not null check (payload_hash ~ '^sha256:[0-9a-f]{64}$'),
  -- With secrets masked, which can make it longer than what was typed.
  reason text check (length(reason) between 1 and 5000),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '24 hours',
  unique (workspace_id, id),
  foreign key (workspace_id, investigation_id, run_id)
    references public.runs (workspace_id, investigation_id, id) on delete cascade,
  constraint only_people_decide check (
    case when status in ('approved', 'denied') then decided_by is not null and decided_at is not null
    else decided_by is null and decided_at is null and reason is null end
  ),
  constraint denied_with_a_reason check (status <> 'denied' or reason is not null)
);
create index approvals_newest on public.approvals (workspace_id, created_at desc, id desc);
create index approvals_pending on public.approvals (workspace_id, expires_at) where status = 'pending';

create table public.tickets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  incident_id uuid not null,
  -- One ticket for each approval, however often the step that creates it is repeated.
  approval_id uuid not null unique,
  -- Counts up within a workspace.
  number int not null check (number > 0),
  title text not null check (length(title) between 1 and 200),
  body text not null check (length(body) between 1 and 20000),
  status text not null default 'open' check (status in ('open', 'in_progress', 'done')),
  -- The place in the column of its status. Two tickets can have the same one, so order by id as well.
  position int not null,
  -- Goes up with every change, so that a change can say which copy it is based on.
  version int not null default 1 check (version > 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (workspace_id, number),
  unique (workspace_id, id),
  foreign key (workspace_id, incident_id) references public.incidents (workspace_id, id) on delete cascade,
  foreign key (workspace_id, approval_id) references public.approvals (workspace_id, id) on delete cascade
);
create index tickets_board on public.tickets (workspace_id, status, position, id);
create index tickets_by_incident on public.tickets (workspace_id, incident_id);

alter table public.approvals enable row level security;
alter table public.tickets enable row level security;
create policy "members read" on public.approvals for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.tickets for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
grant select on public.approvals, public.tickets to authenticated;

-- What the action was about, such as an approval. No foreign key: the entry outlives it.
alter table public.audit_events add column subject_id uuid;

-- As before, and now also the project and the incident, both shared: a ticket refers to its incident, and locking that
-- after the run could deadlock with the deletion of a project.
create or replace function private.lock_run(target_run uuid) returns public.runs
language plpgsql set search_path = ''
as $$
declare
  parents record;
  run public.runs;
begin
  select i.workspace_id, i.project_id, i.id as incident_id into parents
  from public.runs r
  join public.investigations v on v.id = r.investigation_id
  join public.incidents i on i.id = v.incident_id
  where r.id = target_run;
  perform 1 from public.workspaces w where w.id = parents.workspace_id for key share;
  perform 1 from public.projects p where p.id = parents.project_id for key share;
  perform 1 from public.incidents i where i.id = parents.incident_id for key share;
  select * into run from public.runs where id = target_run for no key update;
  if not found then
    raise exception 'run not found' using errcode = 'no_data_found';
  end if;
  return run;
end
$$;

-- Creates the ticket of a run's approved proposal, or returns the one that exists. The only way to create a ticket.
-- Fails, and creates nothing, unless a person's approval is saved.
create function private.create_ticket(target_run uuid) returns public.tickets
language plpgsql set search_path = ''
as $$
declare
  run public.runs := private.lock_run(target_run);
  proposal public.approvals;
  ticket public.tickets;
begin
  select * into proposal from public.approvals a where a.run_id = run.id for no key update;
  if proposal.status is distinct from 'approved' then
    raise exception 'no approval for this ticket' using errcode = 'insufficient_privilege';
  end if;
  -- The run is locked, so nobody can add it between this check and the insert.
  select * into ticket from public.tickets t where t.approval_id = proposal.id;
  if found then
    return ticket;
  end if;
  -- Another run in this workspace could be taking a number at the same time.
  perform pg_advisory_xact_lock(hashtextextended('ticket_number:' || run.workspace_id, 0));
  insert into public.tickets (workspace_id, incident_id, approval_id, number, title, body, position)
  select run.workspace_id, v.incident_id, proposal.id,
         (select coalesce(max(t.number), 0) + 1 from public.tickets t where t.workspace_id = run.workspace_id),
         proposal.title, proposal.body,
         (select coalesce(max(t.position), 0) + 1 from public.tickets t where t.workspace_id = run.workspace_id and t.status = 'open')
  from public.investigations v where v.id = run.investigation_id
  returning * into ticket;
  perform private.add_run_event(run.id, 'ticket', 'ticket_created', jsonb_build_object('id', ticket.id, 'number', ticket.number));
  return ticket;
end
$$;

-- Ends a run for good, with its last event. A proposal that still waits is closed with it. `new_failure` is
-- {code, message}, only for a failed run. The caller has locked the run and checked that it may end.
create function private.end_run(target_run uuid, new_status text, new_failure jsonb default null) returns void
language plpgsql set search_path = ''
as $$
declare
  run public.runs := private.lock_run(target_run);
begin
  update public.runs set status = new_status, failure = new_failure ->> 'code', lease_until = null,
    progress_at = clock_timestamp(), finished_at = clock_timestamp()
  where id = run.id;
  update public.approvals set status = 'cancelled' where run_id = run.id and status = 'pending';
  perform private.add_run_event(run.id, 'run_status:' || new_status, 'run_status',
    jsonb_strip_nulls(jsonb_build_object('status', new_status, 'failure', new_failure)));
  -- As threadId() in src/server/agent/investigate.ts builds it.
  perform private.delete_checkpoints('ws:' || run.workspace_id || '/run:' || run.id);
end
$$;

-- Ends one run that nobody will continue, and returns how, or null when there was nothing to do. By the database's clock:
--   ticket   the proposal was approved, but nothing has happened for 1 hour: the ticket is created;
--   expired  the proposal was not answered within 24 hours: no ticket;
--   failed   anything else without progress for 24 hours. Its evidence is kept.
-- Whoever reads or decides proposals calls it too, so that one that has expired never looks as if it still waits.
create function private.close_if_abandoned(target_run uuid) returns text
language plpgsql set search_path = ''
as $$
declare
  run public.runs := private.lock_run(target_run);
  proposal public.approvals;
begin
  if run.status not in ('queued', 'running', 'waiting_approval') or run.lease_until > clock_timestamp() then
    return null;
  end if;
  select * into proposal from public.approvals a where a.run_id = run.id for no key update;
  if proposal.status = 'approved' and run.progress_at <= clock_timestamp() - interval '1 hour' then
    perform private.create_ticket(run.id);
    perform private.end_run(run.id, 'completed');
    return 'ticket';
  elsif proposal.status = 'pending' and proposal.expires_at <= clock_timestamp() then
    update public.approvals set status = 'expired' where id = proposal.id;
    perform private.end_run(run.id, 'completed');
    return 'expired';
  elsif proposal.status is distinct from 'approved' and proposal.status is distinct from 'pending'
    and run.progress_at <= clock_timestamp() - interval '24 hours' then
    -- The same words as in src/server/runs/failures.ts. tests/approvals/closing.db.test.ts compares them.
    perform private.end_run(run.id, 'failed', jsonb_build_object('code', 'abandoned', 'message',
      'This investigation made no progress for 24 hours, so it was ended. What it had collected is kept.'));
    return 'failed';
  end if;
  return null;
end
$$;

-- For the hourly job: `call private.close_abandoned_runs()`, outside a transaction. A procedure, because each run is
-- closed in a transaction of its own: no locks add up, and one run that fails does not stop the others.
-- Without "set search_path", which would forbid the commit. Every name below has its schema.
create procedure private.close_abandoned_runs()
language plpgsql
as $$
declare
  abandoned uuid;
begin
  for abandoned in
    select r.id from public.runs r left join public.approvals a on a.run_id = r.id
    where r.status in ('queued', 'running', 'waiting_approval') and coalesce(r.lease_until <= clock_timestamp(), true)
      and (a.status = 'pending' and a.expires_at <= clock_timestamp()
        or a.status = 'approved' and r.progress_at <= clock_timestamp() - interval '1 hour'
        or r.progress_at <= clock_timestamp() - interval '24 hours')
    order by r.progress_at
  loop
    begin
      perform private.close_if_abandoned(abandoned);
    exception when others then
      raise warning 'run % could not be closed: %', abandoned, sqlerrm;
    end;
    commit;
  end loop;
end
$$;
revoke execute on procedure private.close_abandoned_runs() from public;
