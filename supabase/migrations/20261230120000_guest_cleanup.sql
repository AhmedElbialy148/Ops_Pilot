-- The hourly job also closes abandoned runs and deletes guests whose time is up. Deleted guests cannot be restored.
-- README.md, "Host it", says how to switch the job off.

-- As before, and now a run whose proposal was denied is completed after 1 hour instead of failing after 24:
--   ticket   the proposal was approved, but nothing has happened for 1 hour: the ticket is created;
--   denied   the same after a denial: no ticket;
--   expired  the proposal was not answered within 24 hours: no ticket;
--   failed   anything else without progress for 24 hours. Its evidence is kept.
create or replace function private.close_if_abandoned(target_run uuid) returns text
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
  if proposal.status in ('approved', 'denied') and run.progress_at <= clock_timestamp() - interval '1 hour' then
    if proposal.status = 'approved' then
      perform private.create_ticket(run.id);
    end if;
    perform private.end_run(run.id, 'completed');
    return case proposal.status when 'approved' then 'ticket' else 'denied' end;
  elsif proposal.status = 'pending' and proposal.expires_at <= clock_timestamp() then
    update public.approvals set status = 'expired' where id = proposal.id;
    perform private.end_run(run.id, 'completed');
    return 'expired';
  elsif coalesce(proposal.status, 'none') not in ('approved', 'denied', 'pending')
    and run.progress_at <= clock_timestamp() - interval '24 hours' then
    -- The same words as in src/server/runs/failures.ts. tests/approvals/closing.db.test.ts compares them.
    perform private.end_run(run.id, 'failed', jsonb_build_object('code', 'abandoned', 'message',
      'This investigation made no progress for 24 hours, so it was ended. What it had collected is kept.'));
    return 'failed';
  end if;
  return null;
end
$$;

-- The procedures below work for the hourly job. Each item has a transaction of its own, so one that fails is only
-- reported, stays as it was and is tried again in the next hour. None waits longer than 5 seconds for a lock, or starts
-- another item after its time limit: hosted Supabase stops the whole job after about 2 minutes, which no
-- "exception when others" catches.
-- Without "set search_path", which would forbid the commit. Every name has its schema.

drop procedure private.close_abandoned_runs();
create procedure private.close_abandoned_runs(time_limit interval default '30 seconds')
language plpgsql
as $$
declare
  stop_at timestamptz := clock_timestamp() + time_limit;
  abandoned uuid;
begin
  for abandoned in
    select r.id from public.runs r left join public.approvals a on a.run_id = r.id
    where r.status in ('queued', 'running', 'waiting_approval') and coalesce(r.lease_until <= clock_timestamp(), true)
      and (a.status = 'pending' and a.expires_at <= clock_timestamp()
        or a.status in ('approved', 'denied') and r.progress_at <= clock_timestamp() - interval '1 hour'
        or r.progress_at <= clock_timestamp() - interval '24 hours')
    order by r.progress_at
  loop
    exit when clock_timestamp() > stop_at;
    begin
      perform set_config('lock_timeout', '5s', true);
      perform private.close_if_abandoned(abandoned);
    exception when others then
      raise warning 'run % could not be closed: %', abandoned, sqlerrm;
    end;
    commit;
  end loop;
end
$$;

-- Deletes one guest: the workspace with all its rows, the saved states of its runs and the anonymous user, or nothing.
-- False, and nothing deleted, unless it is a guest whose time is up by the database's clock. Decided after the row is
-- locked, so nobody can change the answer any more.
-- Every write in a workspace holds a shared lock on this row, so the ones under way finish first and later ones find
-- nothing. The two locks after it are for ticket moves and event streams, as in private.delete_project.
create function private.delete_expired_guest(target_workspace uuid) returns boolean
language plpgsql set search_path = '' set lock_timeout = '5s'
as $$
declare
  workspace public.workspaces;
  members uuid[];
begin
  select * into workspace from public.workspaces where id = target_workspace for update;
  -- "is not true" also covers a null.
  if (workspace.kind = 'guest' and workspace.expires_at <= clock_timestamp()) is not true then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ticket_number:' || target_workspace, 0));
  perform pg_advisory_xact_lock(hashtextextended('run_streams:' || target_workspace, 0));
  select array_agg(m.user_id) into members from public.memberships m where m.workspace_id = target_workspace;
  perform private.delete_checkpoints('ws:' || r.workspace_id || '/run:' || r.id)
  from public.runs r where r.workspace_id = target_workspace;
  delete from public.workspaces where id = target_workspace;
  -- Sessions, tokens and identities go with the user. Someone who added an email is not anonymous any more and stays.
  delete from auth.users where id = any (members) and is_anonymous;
  return true;
end
$$;

create procedure private.delete_expired_guests(time_limit interval default '50 seconds')
language plpgsql
as $$
declare
  stop_at timestamptz := clock_timestamp() + time_limit;
  expired uuid;
begin
  for expired in
    select id from public.workspaces where kind = 'guest' and expires_at <= clock_timestamp() order by expires_at
  loop
    exit when clock_timestamp() > stop_at;
    begin
      perform private.delete_expired_guest(expired);
    exception when others then
      raise warning 'guest workspace % could not be deleted: %', expired, sqlerrm;
    end;
    commit;
  end loop;
end
$$;

-- Deletes an anonymous user without a workspace, left over when entering the demo failed halfway. For an hour, the
-- workspace could still be on its way. Locked first: a workspace that is being added then is either seen or refused.
create function private.delete_orphan_user(target_user uuid) returns boolean
language plpgsql set search_path = '' set lock_timeout = '5s'
as $$
begin
  perform 1 from auth.users where id = target_user for update;
  delete from auth.users u
  where u.id = target_user and u.is_anonymous and u.created_at <= clock_timestamp() - interval '1 hour'
    and not exists (select 1 from public.memberships m where m.user_id = u.id);
  return found;
end
$$;

-- What failed or refused guests leave behind.
create procedure private.delete_guest_leftovers(time_limit interval default '10 seconds')
language plpgsql
as $$
declare
  stop_at timestamptz := clock_timestamp() + time_limit;
  orphan uuid;
begin
  begin
    -- Entering the demo deletes these rows too.
    delete from public.guest_creation_attempts where id in (
      select id from public.guest_creation_attempts where created_at <= clock_timestamp() - interval '1 hour' for update skip locked);
  exception when others then
    raise warning 'old guest creation attempts could not be deleted: %', sqlerrm;
  end;
  commit;
  for orphan in
    select u.id from auth.users u
    where u.is_anonymous and u.created_at <= clock_timestamp() - interval '1 hour'
      and not exists (select 1 from public.memberships m where m.user_id = u.id)
    order by u.created_at
  loop
    exit when clock_timestamp() > stop_at;
    begin
      perform private.delete_orphan_user(orphan);
    exception when others then
      raise warning 'anonymous user % could not be deleted: %', orphan, sqlerrm;
    end;
    commit;
  end loop;
end
$$;

-- Everything that has to happen every hour. Expired logs come last: they can be too many for one hour, and what was
-- deleted before the job is stopped stays deleted.
create or replace procedure private.run_hourly_jobs()
language plpgsql
as $$
begin
  call private.close_abandoned_runs();
  call private.delete_expired_guests();
  call private.delete_guest_leftovers();
  call private.delete_expired_data();
end
$$;

revoke execute on procedure private.close_abandoned_runs(interval) from public;
revoke execute on procedure private.delete_expired_guests(interval) from public;
revoke execute on procedure private.delete_guest_leftovers(interval) from public;
