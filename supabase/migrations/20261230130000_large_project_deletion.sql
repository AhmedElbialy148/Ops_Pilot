-- Keeps deleting a project with many incidents fast, whatever Postgres knew about the table before.

create or replace function private.delete_project(target_workspace uuid, target_project uuid) returns boolean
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
  -- As in src/server/runs/streams.ts, which removes old streams of a run and adds a new one to it.
  perform pg_advisory_xact_lock(hashtextextended('run_streams:' || target_workspace, 0));
  perform private.delete_checkpoints('ws:' || r.workspace_id || '/run:' || r.id)
  from public.runs r
  join public.investigations v on v.id = r.investigation_id
  join public.incidents i on i.id = v.incident_id
  where i.workspace_id = target_workspace and i.project_id = target_project;
  -- For each incident, Postgres looks for later ones that name it. With old statistics it takes a workspace to have few
  -- incidents, does not use the index incidents_by_previous, and reads all of them each time.
  if (select count(*) from public.incidents where workspace_id = target_workspace and project_id = target_project) > 1000 then
    analyze public.incidents;
  end if;
  delete from public.projects where workspace_id = target_workspace and id = target_project;
  return true;
end
$$;
