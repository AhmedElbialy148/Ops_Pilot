-- How runs are started, counted and continued: guest usage per day, the simulated failure of a run, and the tables in
-- which LangGraph saves its state.

-- Guest runs of all workspaces together. The count per workspace is workspaces.runs_used.
create table public.usage_counters (
  -- In UTC.
  day date primary key,
  guest_runs int not null check (guest_runs >= 0)
);
alter table public.usage_counters enable row level security;
create policy "server only" on public.usage_counters to anon, authenticated using (false);

-- The first attempt of this tool fails on purpose. Stored, so that a run that continues elsewhere still knows it.
alter table public.runs add column simulate_failure text check (simulate_failure in ('search_logs'));

-- LangGraph's tables, exactly as setup() of @langchain/langgraph-checkpoint-postgres 1.2.0 creates them, so that the
-- app never has to run it. tests/runs/checkpoints.db.test.ts fails when the installed version needs something else.
-- The schema is not exposed through Supabase's API, and browser roles have no rights in it.
create schema langgraph;

create table langgraph.checkpoint_migrations (
  v integer primary key
);
create table langgraph.checkpoints (
  thread_id text not null,
  checkpoint_ns text not null default '',
  checkpoint_id text not null,
  parent_checkpoint_id text,
  type text,
  checkpoint jsonb not null,
  metadata jsonb not null default '{}',
  primary key (thread_id, checkpoint_ns, checkpoint_id)
);
create table langgraph.checkpoint_blobs (
  thread_id text not null,
  checkpoint_ns text not null default '',
  channel text not null,
  version text not null,
  type text not null,
  blob bytea,
  primary key (thread_id, checkpoint_ns, channel, version)
);
create table langgraph.checkpoint_writes (
  thread_id text not null,
  checkpoint_ns text not null default '',
  checkpoint_id text not null,
  task_id text not null,
  idx integer not null,
  channel text not null,
  type text,
  blob bytea not null,
  task_path text not null default '',
  primary key (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);
-- What setup() would record: every step is done.
insert into langgraph.checkpoint_migrations (v) select generate_series(0, 5);

-- A run that ended never continues, so its saved state is no longer needed.
create function private.delete_checkpoints(target_thread text) returns void
language sql set search_path = ''
as $$
  delete from langgraph.checkpoint_writes where thread_id = target_thread;
  delete from langgraph.checkpoint_blobs where thread_id = target_thread;
  delete from langgraph.checkpoints where thread_id = target_thread;
$$;
