-- Documents that the owner uploads. The file is kept in a private bucket, so that processing can start again.

alter table public.documents
  -- Goes up with every retry. Processing may save something only while its own number is the latest.
  add column attempt int not null default 1 check (attempt > 0),
  -- Why it failed, as a code. src/server/knowledge/vocabulary.ts has the words.
  add column failure text check (length(failure) between 1 and 50),
  add constraint documents_failure_when_failed check (failure is null or status = 'failed');

-- No policies on storage.objects for this bucket: browser roles can neither read nor write it. Only the server does, with
-- the secret key. The path of a file is <workspace ID>/<document ID>.
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise warning 'Supabase Storage is off, so documents cannot be uploaded';
    return;
  end if;
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('documents', 'documents', false, 4194304, array['application/pdf', 'text/markdown'])
  on conflict (id) do update
    set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
end
$$;
