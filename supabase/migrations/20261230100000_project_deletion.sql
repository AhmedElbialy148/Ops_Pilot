-- Makes deleting a project with many incidents fast, and safe while someone opens a page that follows its investigations.

-- For each deleted incident, Postgres looks for later ones that name it. Without this it read all of them each time.
create index incidents_by_previous on public.incidents (workspace_id, previous_incident_id) where previous_incident_id is not null;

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
  delete from public.projects where workspace_id = target_workspace and id = target_project;
  return true;
end
$$;
