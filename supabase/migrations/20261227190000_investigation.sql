-- What the agent collects and concludes about one incident. Foreign keys carry the workspace, and where it matters the
-- investigation, so a finding can cite only evidence of its own investigation.

create table public.investigations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  incident_id uuid not null,
  created_at timestamptz not null default now(),
  -- One per incident. The workspace comes first because the foreign key looks rows up by both.
  unique (workspace_id, incident_id),
  unique (workspace_id, id),
  foreign key (workspace_id, incident_id) references public.incidents (workspace_id, id) on delete cascade
);

create table public.runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  investigation_id uuid not null,
  kind text not null check (kind in ('initial', 'follow_up')),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  -- Goes up each time a server takes over the run. A write from an older segment must be refused.
  segment int not null default 0 check (segment >= 0),
  lease_until timestamptz,
  -- Set when a tool kept failing or a limit was reached, so evidence may be missing.
  partial boolean not null default false,
  -- [{code, message}], in order: what the reader must know about the result.
  notices jsonb not null default '[]' check (jsonb_typeof(notices) = 'array'),
  model_calls int not null default 0 check (model_calls >= 0),
  -- Null until a provider reports usage. Never show it as zero.
  input_tokens int check (input_tokens >= 0),
  output_tokens int check (output_tokens >= 0),
  -- When above zero, the two totals are incomplete.
  calls_without_usage int not null default 0 check (calls_without_usage >= 0),
  -- A code such as provider_overloaded, only when the run failed.
  failure text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  -- When the run last moved on.
  progress_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, investigation_id, id),
  foreign key (workspace_id, investigation_id) references public.investigations (workspace_id, id) on delete cascade
);
create unique index runs_one_active on public.runs (investigation_id, kind)
  where status in ('queued', 'running', 'waiting_approval');
create index runs_newest on public.runs (workspace_id, created_at desc, id desc);

create table public.run_events (
  run_id uuid not null,
  seq int not null check (seq > 0),
  workspace_id uuid not null,
  -- The same for the same event when a step repeats, so it is stored once.
  event_key text not null check (length(event_key) between 1 and 200),
  type text not null check (type in (
    'step_started', 'step_finished', 'tool_started', 'tool_finished', 'tool_denied', 'warning', 'text', 'finding',
    'approval_requested', 'ticket_created', 'run_status')),
  data jsonb not null default '{}',
  created_at timestamptz not null default clock_timestamp(),
  primary key (run_id, seq),
  unique (run_id, event_key),
  foreign key (workspace_id, run_id) references public.runs (workspace_id, id) on delete cascade
);

create table public.tool_calls (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  run_id uuid not null,
  -- The place of the call in the run: turn and position. Never the model's own ID.
  call_key text not null,
  attempt int not null check (attempt > 0),
  -- As the model wrote it, so it can name a tool that does not exist.
  tool text not null check (length(tool) between 1 and 100),
  arguments jsonb not null default '{}',
  status text not null check (status in ('ok', 'failed', 'denied')),
  summary text not null,
  -- What the call returned, in the order the model saw it. Lets a repeated step give the same answer.
  evidence_ids uuid[] not null default '{}',
  duration_ms int not null check (duration_ms >= 0),
  created_at timestamptz not null default clock_timestamp(),
  unique (run_id, call_key, attempt),
  foreign key (workspace_id, run_id) references public.runs (workspace_id, id) on delete cascade
);

create table public.evidence (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  investigation_id uuid not null,
  -- The run that collected it.
  run_id uuid not null,
  -- What the model cites, such as L3. Unique in the investigation, so a later run cannot confuse two items.
  label text not null check (label ~ '^[LCRI][1-9][0-9]*$'),
  kind text not null check (kind in ('log', 'change', 'passage', 'incident')),
  -- The row it was copied from. No foreign key: the copy outlives the log.
  source text not null,
  locator text not null,
  snapshot text not null,
  occurred_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (investigation_id, label),
  unique (run_id, source),
  unique (workspace_id, investigation_id, id),
  foreign key (workspace_id, investigation_id, run_id)
    references public.runs (workspace_id, investigation_id, id) on delete cascade
);

create table public.findings (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  investigation_id uuid not null,
  run_id uuid not null,
  -- The most likely cause first.
  position int not null check (position > 0),
  title text not null,
  component text not null,
  -- Component and category come from lists that the agent's code checks.
  cause_category text not null,
  qualifier text not null check (qualifier in ('well_supported', 'plausible', 'weak')),
  explanation text not null,
  next_check text not null,
  created_at timestamptz not null default now(),
  unique (run_id, position),
  unique (workspace_id, investigation_id, id),
  foreign key (workspace_id, investigation_id, run_id)
    references public.runs (workspace_id, investigation_id, id) on delete cascade
);

create table public.finding_evidence (
  workspace_id uuid not null,
  investigation_id uuid not null,
  finding_id uuid not null,
  evidence_id uuid not null,
  relation text not null check (relation in ('supports', 'contradicts')),
  primary key (finding_id, evidence_id),
  foreign key (workspace_id, investigation_id, finding_id)
    references public.findings (workspace_id, investigation_id, id) on delete cascade,
  foreign key (workspace_id, investigation_id, evidence_id)
    references public.evidence (workspace_id, investigation_id, id) on delete cascade
);
create index finding_evidence_by_evidence on public.finding_evidence (evidence_id);

-- Every write for a run starts with this. Lock order: workspace (shared), run. Like private.lock_project, it cannot
-- deadlock with a deletion, which locks the workspace first.
-- The caller can compare the returned segment and status before it writes.
create function private.lock_run(target_run uuid) returns public.runs
language plpgsql set search_path = ''
as $$
declare
  run public.runs;
begin
  perform 1 from public.workspaces w
  where w.id = (select r.workspace_id from public.runs r where r.id = target_run)
  for key share;
  select * into run from public.runs where id = target_run for no key update;
  if not found then
    raise exception 'run not found' using errcode = 'no_data_found';
  end if;
  return run;
end
$$;

-- Adds a progress event and returns its number, or null when this event was stored before. Numbers have no gaps and
-- become visible in order, because the run stays locked until the transaction ends.
create function private.add_run_event(target_run uuid, new_key text, new_type text, new_data jsonb) returns int
language plpgsql set search_path = ''
as $$
declare
  run public.runs := private.lock_run(target_run);
  number int;
begin
  insert into public.run_events (run_id, seq, workspace_id, event_key, type, data)
  select run.id, coalesce(max(e.seq), 0) + 1, run.workspace_id, new_key, new_type, new_data
  from public.run_events e where e.run_id = run.id
  on conflict (run_id, event_key) do nothing
  returning seq into number;
  return number;
end
$$;

alter table public.investigations enable row level security;
alter table public.runs enable row level security;
alter table public.run_events enable row level security;
alter table public.tool_calls enable row level security;
alter table public.evidence enable row level security;
alter table public.findings enable row level security;
alter table public.finding_evidence enable row level security;

create policy "members read" on public.investigations for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.runs for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.run_events for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.tool_calls for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.evidence for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.findings for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
create policy "members read" on public.finding_evidence for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));

grant select on public.investigations, public.runs, public.run_events, public.tool_calls, public.evidence,
  public.findings, public.finding_evidence to authenticated;
