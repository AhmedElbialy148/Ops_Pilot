"use client";

import { useRouter } from "next/navigation";
import { useActionState } from "react";
import type { AiProvider } from "@/server/ai/provider";
import type { Project } from "@/server/projects/projects";
import styles from "./integrations.module.css";
import { Problem, Submit } from "./parts";
import { send, type Refusal } from "./send";

type Props = {
  project: Project;
  provider: AiProvider;
  /** The ID of the card's heading. */
  heading: string;
};

/** Asks the owner to agree before data of a connected app goes to the AI provider, and lets them take that back. */
export function AiUse({ project, provider, heading }: Props) {
  const router = useRouter();
  const on = project.aiAllowed;
  const [{ news, ...refusal }, change, pending] = useActionState(async (): Promise<Partial<Refusal> & { news?: string }> => {
    const answer = await send<Project>("PATCH", `/${project.id}`, on ? { aiAllowed: false } : { aiAllowed: true, aiProvider: provider.id });
    if ("error" in answer) return answer;
    // The button is about to disappear, and the focus with it.
    document.getElementById(heading)?.focus();
    router.refresh();
    return { news: on ? "AI use is off. A running investigation stops before its next request to the AI." : "AI use is on." };
  }, {});
  return (
    <div className={styles.actions}>
      {project.aiAskAgain && (
        <p className={styles.askAgain}>
          The AI provider has changed since you agreed. It is now {provider.name}. AI use is off until you have read the new notice and
          agreed again.
        </p>
      )}
      {on ? (
        <form action={change} aria-label={`AI use of ${project.name}`} className={styles.bare}>
          <Submit pending={pending} busy="Turning off…" variant="secondary">Turn off AI use</Submit>
        </form>
      ) : (
        <details>
          <summary>Turn on AI use</summary>
          <form action={change} className={styles.form} aria-label={`AI use of ${project.name}`}>
            <p>With AI use on, you can start investigations of this app and ask questions about them. Each one sends data to an outside company.</p>
            <ul className={styles.points}>
              <li><strong>Who receives it:</strong> {provider.name}.</li>
              <li>
                <strong>What is sent:</strong> log lines, changes, earlier incidents, matching passages of runbooks, and your questions.
                Recognised secrets are masked first. Names, email addresses and other personal data are not, and an unusual secret can be missed.
              </li>
              <li><strong>What may happen with it:</strong> {provider.terms}</li>
              <li>
                <strong>What was sent cannot be taken back.</strong> Turning AI use off or deleting this project only stops more from being sent.
              </li>
            </ul>
            <label className={styles.agree}>
              <input type="checkbox" required />
              <span>I have read this, and I agree that data of <span className={styles.outside}>{project.name}</span> is sent to {provider.name}.</span>
            </label>
            <div><Submit pending={pending} busy="Turning on…">Turn on AI use</Submit></div>
          </form>
        </details>
      )}
      <Problem {...(pending ? {} : refusal)} />
      {/* Always present, so that screen readers announce what appears in it. */}
      <p role="status" className={styles.news}>{!pending && news}</p>
    </div>
  );
}
