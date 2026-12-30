"use client";

import { useRouter } from "next/navigation";
import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ProjectWithKey } from "@/server/projects/projects";
import { RETENTION, THRESHOLD, WINDOW } from "@/server/projects/vocabulary";
import styles from "./integrations.module.css";
import { NewKey } from "./new-key";
import { Field, Problem, Submit } from "./parts";
import { send, type Refusal } from "./send";

const EMPTY = { name: "", days: String(RETENTION.usual), errors: "10", minutes: "5" };

/** Creates a project, then shows its key in place of the form. */
export function ConnectForm({ isFirst }: { isFirst: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(isFirst);
  const [created, setCreated] = useState<ProjectWithKey | null>(null);
  const [draft, setDraft] = useState(EMPTY);
  const [refusal, create, pending] = useActionState(async (): Promise<Partial<Refusal>> => {
    const answer = await send<ProjectWithKey>("POST", "", {
      name: draft.name, logRetentionDays: Number(draft.days), errorThreshold: Number(draft.errors), windowMinutes: Number(draft.minutes),
    });
    if ("error" in answer) return answer;
    setCreated(answer.body);
    setDraft(EMPTY);
    router.refresh();
    return {};
  }, {});

  if (created) {
    return (
      <NewKey name={created.name} newKey={created.newKey} onDone={() => {
        setCreated(null);
        setOpen(false);
        document.getElementById(`project-${created.id}`)?.focus();
      }} />
    );
  }
  if (!open) return <div><Button onClick={() => setOpen(true)}>Connect an app</Button></div>;
  const field = (name: keyof typeof EMPTY) => ({
    id: `new-${name}`, value: draft[name], required: true,
    onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [name]: event.target.value }),
  });
  return (
    <form action={create} className={styles.form} aria-label="Connect an app">
      <Field {...field("name")} label="Name of the app" maxLength={100} autoComplete="off" autoFocus={!isFirst} />
      <Field
        {...field("days")} label="Days to keep its logs" type="number" min={RETENTION.min} max={RETENTION.max}
        hint={`From ${RETENTION.min} to ${RETENTION.max}. Older logs and changes are deleted for good. Fewer days are safer if the logs contain personal data.`}
      />
      <fieldset className={styles.rule}>
        <legend>Open an incident at</legend>
        <Field {...field("errors")} label="Errors of one service" type="number" {...THRESHOLD} />
        <Field {...field("minutes")} label="Within minutes" type="number" {...WINDOW} />
      </fieldset>
      <Problem {...(pending ? {} : refusal)} />
      <div><Submit pending={pending} busy="Creating…">Create project and key</Submit></div>
    </form>
  );
}
