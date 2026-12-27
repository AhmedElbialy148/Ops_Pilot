-- Runbooks and past incidents, split into passages that are searched by words and by meaning (ADR-003).
-- A document without a workspace belongs to the shared library, which every member may read.

create extension if not exists vector with schema extensions;

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid references public.workspaces (id) on delete cascade,
  -- workspace_id, with zeros for the library. A foreign key ignores rows that contain a null, so passages use this.
  scope uuid not null generated always as (coalesce(workspace_id, '00000000-0000-0000-0000-000000000000')) stored,
  title text not null check (length(title) between 1 and 200),
  -- The file it came from. Identifies a library document.
  source_name text not null check (length(source_name) between 1 and 200),
  -- Changes when the text or the embedding model does.
  content_hash text,
  status text not null check (status in ('processing', 'ready', 'failed')),
  -- When processing last moved on.
  progress_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (id, scope)
);
create unique index documents_library_source on public.documents (source_name) where workspace_id is null;
create index documents_by_workspace on public.documents (workspace_id);

-- Every run of letters and digits is a word, so DB_POOL_MAX and pool-size are found in any notation.
create function private.search_words(content text) returns text
language sql immutable parallel safe set search_path = ''
as $$ select regexp_replace(content, '[^[:alnum:]]+', ' ', 'g') $$;

create function private.search_vector(title text, location text, body text) returns tsvector
language sql immutable parallel safe set search_path = ''
as $$
  select setweight(to_tsvector('pg_catalog.english', private.search_words(title || ' ' || location)), 'B')
      || setweight(to_tsvector('pg_catalog.english', private.search_words(body)), 'C')
$$;

-- Any of the words may match, but the parts of one word, such as DB_POOL_MAX, must stand together.
-- Takes any text: phraseto_tsquery has no syntax that could be wrong. Null, which matches nothing, without any word.
create function private.search_query(content text) returns tsquery
language sql immutable parallel safe set search_path = '' set client_min_messages = 'warning'
as $$
  select string_agg(nullif(part::text, ''), ' | ')::tsquery
  from regexp_split_to_table(content, '\s+') word,
       phraseto_tsquery('pg_catalog.english', private.search_words(word)) part
$$;

create table public.passages (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null,
  workspace_id uuid references public.workspaces (id) on delete cascade,
  scope uuid not null generated always as (coalesce(workspace_id, '00000000-0000-0000-0000-000000000000')) stored,
  position int not null check (position > 0),
  -- Copied from the document, so that a search can match it. Titles do not change.
  document_title text not null,
  -- Where it stands in the document, such as a heading.
  locator text not null check (length(locator) between 1 and 300),
  body text not null check (length(body) between 1 and 8000),
  -- No index: an exact scan is fast enough for 5,000 passages, and HNSW stops at 2,000 dimensions.
  embedding extensions.vector(3072) not null,
  -- Vectors of different models cannot be compared.
  embedding_model text not null,
  search tsvector not null generated always as (private.search_vector(document_title, locator, body)) stored,
  created_at timestamptz not null default now(),
  unique (document_id, position),
  -- A passage has the same reach as its document, so private text cannot end up in the library.
  foreign key (document_id, scope) references public.documents (id, scope) on delete cascade
);
create index passages_by_words on public.passages using gin (search);
create index passages_by_workspace on public.passages (workspace_id);

alter table public.documents enable row level security;
alter table public.passages enable row level security;

-- The library is for members only: a guest whose time is up no longer has a workspace here.
create policy "members read" on public.documents for select to authenticated
  using (workspace_id in (select private.my_workspace_ids())
    or (workspace_id is null and exists (select private.my_workspace_ids())));
create policy "members read" on public.passages for select to authenticated
  using (workspace_id in (select private.my_workspace_ids())
    or (workspace_id is null and exists (select private.my_workspace_ids())));

grant select (id, workspace_id, title, status, progress_at, created_at) on public.documents to authenticated;
grant select (id, workspace_id, document_id, position, document_title, locator, body, created_at)
  on public.passages to authenticated;
