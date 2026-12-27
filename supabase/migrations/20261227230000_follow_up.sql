-- Questions about an investigation. A question is a run of its own, with its answer and what the answer cites.

alter table public.runs
  -- With secrets masked, which can make it longer than what was typed.
  add column question text check (length(question) between 1 and 20000),
  -- Null until it was answered, and for ever if the run ended before that.
  add column answer text check (length(answer) > 0),
  add constraint only_follow_ups_have_a_question check ((kind = 'follow_up') = (question is not null)),
  add constraint only_questions_have_an_answer check (answer is null or question is not null);

-- An answer can cite what an earlier run collected, but only evidence of its own investigation.
create table public.answer_evidence (
  workspace_id uuid not null,
  investigation_id uuid not null,
  run_id uuid not null,
  evidence_id uuid not null,
  primary key (run_id, evidence_id),
  foreign key (workspace_id, investigation_id, run_id)
    references public.runs (workspace_id, investigation_id, id) on delete cascade,
  foreign key (workspace_id, investigation_id, evidence_id)
    references public.evidence (workspace_id, investigation_id, id) on delete cascade
);
create index answer_evidence_by_evidence on public.answer_evidence (evidence_id);

alter table public.answer_evidence enable row level security;
create policy "members read" on public.answer_evidence for select to authenticated
  using (workspace_id in (select private.my_workspace_ids()));
grant select on public.answer_evidence to authenticated;
