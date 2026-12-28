-- Searches by time of arrival, and a limit on open event streams.

-- Logs and changes are searched by the app's time and by the time of arrival (src/server/incidents/around.ts).
create index log_events_by_arrival on public.log_events (project_id, service, received_at);
create index change_events_by_arrival on public.change_events (project_id, received_at);

-- One row for each open event stream, on whichever server. A server that stops leaves its rows behind, and they stop
-- counting when they expire.
create table public.run_streams (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  run_id uuid not null,
  expires_at timestamptz not null,
  foreign key (workspace_id, run_id) references public.runs (workspace_id, id) on delete cascade
);
create index run_streams_by_run on public.run_streams (workspace_id, run_id);
alter table public.run_streams enable row level security;
create policy "server only" on public.run_streams to anon, authenticated using (false);
