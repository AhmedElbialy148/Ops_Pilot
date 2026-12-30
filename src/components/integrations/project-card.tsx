"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useState } from "react";
import { Time } from "@/components/incidents/badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import type { AiProvider } from "@/server/ai/provider";
import type { Project, ProjectWithKey } from "@/server/projects/projects";
import { RETENTION, THRESHOLD, WINDOW } from "@/server/projects/vocabulary";
import { AiUse } from "./ai-use";
import styles from "./integrations.module.css";
import { NewKey } from "./new-key";
import { Field, Problem, Submit } from "./parts";
import { send, type Refusal } from "./send";
import { amount, days, LIST_HEADING, warningsOf } from "./words";

type Result = Partial<Refusal> & { news?: string };

export function ProjectCard({ project, rule, provider }: { project: Project; rule: string; provider: AiProvider }) {
  const router = useRouter();
  const [newKey, setNewKey] = useState<string | null>(null);
  const real = project.kind === "real";
  const warnings = warningsOf(project);
  const { today } = project;
  const heading = `project-${project.id}`;
  return (
    <Panel className={styles.stack} aria-labelledby={heading}>
      <div className={styles.row}>
        <h3 id={heading} tabIndex={-1} className={styles.outside}>{project.name}</h3>
        {!real ? <Badge>Simulated</Badge>
          : !project.key ? <Badge tone="warning">No key</Badge>
          : !project.lastLogAt ? <Badge tone="warning">Waiting for logs</Badge>
          : <Badge>Connected</Badge>}
      </div>

      {warnings.length > 0 && <ul className={styles.warnings}>{warnings.map((text) => <li key={text}>{text}</li>)}</ul>}

      <dl className={styles.facts}>
        <div>
          <dt>Last log received</dt>
          <dd>{project.lastLogAt ? <Time at={project.lastLogAt} /> : "Nothing received yet"}</dd>
        </div>
        <div>
          <dt>Today (UTC)</dt>
          <dd>{amount(today.logs, "log")}, {amount(today.errors, "error")}, {amount(today.changes, "change")}</dd>
        </div>
        <div><dt>Opens an incident at</dt><dd>{rule}</dd></div>
        <div><dt>Logs are kept for</dt><dd>{days(project.logRetentionDays ?? 7)}</dd></div>
        {real && (
          <>
            <div>
              <dt>Key</dt>
              <dd>{project.key ? <><code>{project.key.prefix}…</code> from <Time at={project.key.createdAt} /></> : "None, so nothing can be received"}</dd>
            </div>
            <div>
              <dt>AI use</dt>
              <dd>{project.aiAllowed ? `On. Investigations and questions send data to ${provider.name}.` : "Off. Nothing of this app is sent to an AI provider."}</dd>
            </div>
          </>
        )}
      </dl>

      <div className={styles.row}>
        <Link href={`/incidents?project=${project.id}`}>Show incidents<span className={styles.hidden}> of {project.name}</span></Link>
        <span className={styles.muted}>{project.activeIncidents} active</span>
      </div>

      {real && project.key && !project.lastLogAt && !newKey && (
        <div className={styles.note}>
          <p>Nothing has arrived yet. Check that:</p>
          <ul>
            <li>the app runs with <code>OPSPILOT_URL</code> and <code>OPSPILOT_KEY</code>, and was restarted after you set them;</li>
            <li>its key starts with <code>{project.key.prefix}</code>;</li>
            <li>the reply to a test from a terminal has the status 202. The guide <code>docs/guides/connect-an-app.md</code> explains the others.</li>
          </ul>
          <div><Button variant="secondary" onClick={() => router.refresh()}>Check again</Button></div>
        </div>
      )}

      {newKey && <NewKey name={project.name} newKey={newKey} onDone={() => {
        setNewKey(null);
        document.getElementById(heading)?.focus();
      }} />}

      {real && <AiUse project={project} provider={provider} heading={heading} />}

      <div className={styles.actions}>
        <details>
          <summary>{real ? "Change settings" : "Change the rule"}</summary>
          <Settings project={project} />
        </details>
        {real && (
          <>
            <details>
              <summary>{project.key ? "Replace or revoke the key" : "Create a key"}</summary>
              <Key project={project} onNew={setNewKey} />
            </details>
            <details>
              <summary>Delete</summary>
              <Delete project={project} />
            </details>
          </>
        )}
      </div>
    </Panel>
  );
}

function Settings({ project }: { project: Project }) {
  const router = useRouter();
  const saved = {
    name: project.name, days: String(project.logRetentionDays ?? ""), errors: String(project.errorThreshold), minutes: String(project.windowMinutes),
  };
  const [draft, setDraft] = useState(saved);
  const [{ news, ...refusal }, save, pending] = useActionState(async (): Promise<Result> => {
    const answer = await send<Project>("PATCH", `/${project.id}`, {
      ...(project.kind === "real" && { name: draft.name, logRetentionDays: Number(draft.days) }),
      errorThreshold: Number(draft.errors), windowMinutes: Number(draft.minutes),
    });
    if ("error" in answer) return answer;
    router.refresh();
    return { news: "Saved." };
  }, {});
  const field = (name: keyof typeof draft) => ({
    id: `${name}-${project.id}`, value: draft[name], required: true,
    onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [name]: event.target.value }),
  });
  const fewer = project.logRetentionDays !== null && draft.days !== "" && Number(draft.days) < project.logRetentionDays;
  return (
    <form action={save} className={styles.form} aria-label={`Settings of ${project.name}`}>
      {project.kind === "real" && (
        <>
          <Field {...field("name")} label="Name of the app" maxLength={100} autoComplete="off" />
          <Field {...field("days")} label="Days to keep its logs" type="number" min={RETENTION.min} max={RETENTION.max} />
        </>
      )}
      {/* Always present, so that screen readers announce what appears in it. */}
      <div role="status" className={styles.warning}>
        {fewer && (
          <p>
            Logs and changes older than {days(Number(draft.days))} will be deleted within about an hour. This cannot be undone.
            Evidence that an investigation has saved stays.
          </p>
        )}
      </div>
      <fieldset className={styles.rule}>
        <legend>Open an incident at</legend>
        <Field {...field("errors")} label="Errors of one service" type="number" {...THRESHOLD} />
        <Field {...field("minutes")} label="Within minutes" type="number" {...WINDOW} />
      </fieldset>
      <Problem {...(pending ? {} : refusal)} />
      <div className={styles.row}>
        <Submit pending={pending} busy="Saving…" variant="secondary">{fewer ? "Save and delete older logs" : "Save"}</Submit>
        <span role="status" className={styles.news}>{!pending && news}</span>
      </div>
    </form>
  );
}

function Key({ project, onNew }: { project: Project; onNew: (key: string) => void }) {
  const router = useRouter();
  const [{ news, ...refusal }, change, pending] = useActionState(async (_: Result, form: FormData): Promise<Result> => {
    const revoke = form.get("do") === "revoke";
    const answer = await send<ProjectWithKey | null>(revoke ? "DELETE" : "POST", `/${project.id}/key`);
    if ("error" in answer) return answer;
    if (answer.body) onNew(answer.body.newKey);
    router.refresh();
    return { news: revoke ? "The key was revoked. It no longer works." : "" };
  }, {});
  return (
    <form action={change} className={styles.form} aria-label={`Key of ${project.name}`}>
      {project.key && (
        <p>
          The current key stops working at once either way. Until the app has a new key, its logs are refused and OpsPilot cannot
          notice its failures.
        </p>
      )}
      <Problem {...(pending ? {} : refusal)} />
      <div className={styles.row}>
        <Submit pending={pending} busy="Working…" variant="secondary" name="do" value="replace">
          {project.key ? "Replace the key" : "Create a key"}
        </Submit>
        {project.key && <Submit pending={pending} busy="Working…" variant="secondary" name="do" value="revoke">Revoke without a new one</Submit>}
        <span role="status" className={styles.news}>{!pending && news}</span>
      </div>
    </form>
  );
}

function Delete({ project }: { project: Project }) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [refusal, remove, pending] = useActionState(async (): Promise<Result> => {
    const answer = await send<null>("DELETE", `/${project.id}`, { name: typed });
    if ("error" in answer) return answer;
    // This card is about to disappear, and the focus with it.
    document.getElementById(LIST_HEADING)?.focus();
    router.refresh();
    return {};
  }, {});
  return (
    <form action={remove} className={styles.form} aria-label={`Delete ${project.name}`}>
      <p>
        This deletes the project with its logs, incidents, investigations and tickets, and stops its key. It cannot be undone.
      </p>
      <Field
        id={`delete-${project.id}`} label={`Type ${project.name} to confirm`} value={typed} required autoComplete="off"
        onChange={(event) => setTyped(event.target.value)}
      />
      <Problem {...(pending ? {} : refusal)} />
      <div><Submit pending={pending} busy="Deleting…" variant="secondary">Delete project</Submit></div>
    </form>
  );
}
