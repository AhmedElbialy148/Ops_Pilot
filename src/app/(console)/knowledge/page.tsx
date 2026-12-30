import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { OwnDocuments } from "@/components/knowledge/own-documents";
import { Panel } from "@/components/ui/panel";
import { requirePageSession, type Session } from "@/server/auth/session";
import { ProblemError } from "@/server/http/problem";
import { listDocuments, readLibrary } from "@/server/knowledge/documents";
import { MAX_SEARCH_LENGTH, searchKnowledge } from "@/server/knowledge/search";
import styles from "./knowledge.module.css";
import { ClearSearch, SearchForm } from "./search-form";

export const metadata: Metadata = { title: "Knowledge" };

// Recorded in content/library/queries.json, so they work without an AI key too.
const EXAMPLES = ["pool-size", "ENOTFOUND", "Nobody can log in because the server time is off"];

type Query = Record<string, string | string[] | undefined>;

export default async function KnowledgePage({ searchParams }: { searchParams: Promise<Query> }) {
  const session = await requirePageSession();
  const { q } = await searchParams;
  // Other parameters, such as those that mail programs add to links, are ignored.
  const asked = Array.isArray(q) ? q[0] : q;
  const text = asked?.trim() ?? "";
  return (
    <div className={shared.page}>
      <h1>Knowledge</h1>
      <SearchForm text={text} maxLength={MAX_SEARCH_LENGTH} />
      {text ? (
        <Suspense fallback={<Loading what="results" />}><Results session={session} text={text} /></Suspense>
      ) : (
        <p className={styles.examples}>
          <span>Try:</span>
          {EXAMPLES.map((example) => (
            // Not prefetched: that would run the search.
            <Link key={example} href={`/knowledge?${new URLSearchParams({ q: example })}`} prefetch={false}>{example}</Link>
          ))}
        </p>
      )}
      {session.role === "owner" && (
        <Suspense fallback={<Loading what="your documents" />}><Own workspaceId={session.workspaceId} /></Suspense>
      )}
      <Suspense fallback={<Loading what="the library" />}><Library /></Suspense>
    </div>
  );
}

async function Results({ session, text }: { session: Session; text: string }) {
  const found = await searchKnowledge(session, { q: text }).catch((error: unknown) => {
    if (error instanceof ProblemError && error.code === "validation") return null;
    throw error;
  });
  const count = found?.items.length ?? 0;
  return (
    <Panel className={shared.stack} aria-labelledby="results">
      <div className={shared.top}>
        <h2 id="results" className={shared.heading}>Results</h2>
        <ClearSearch />
      </div>
      <div role="status" className={shared.stack}>
        <p className={shared.muted}>
          {!found ? `Enter 1 to ${MAX_SEARCH_LENGTH} characters.`
            : count === 0 ? "No passages match."
            : `${count} ${count === 1 ? "passage" : "passages"}, best match first`}
        </p>
        {found?.degraded && (
          <p className={styles.notice}>Search by meaning is not available. Only your words were compared.</p>
        )}
      </div>
      {found && count === 0 && <p>Try other words, or look through the library below.</p>}
      {found && count > 0 && (
        <ol className={styles.results} aria-label="Matching passages">
          {found.items.map((passage) => (
            <li key={passage.id} className={styles.result}>
              <h3 className={styles.title}>{passage.title}</h3>
              <p className={`${shared.muted} ${shared.outside}`}>
                {passage.location} · {passage.library ? "Shared library" : "Your document"}
              </p>
              <p className={styles.text}>{passage.text}</p>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

async function Own({ workspaceId }: { workspaceId: string }) {
  return <OwnDocuments loaded={(await listDocuments(workspaceId)).filter(({ library }) => !library)} />;
}

async function Library() {
  const documents = await readLibrary();
  return (
    <Panel className={shared.stack} aria-labelledby="library">
      <h2 id="library" className={shared.heading}>Shared library</h2>
      {documents.length === 0 ? <p>The library is empty.</p> : (
        <>
          <p className={shared.muted}>{documents.length} sample runbooks and past incidents. Open one to read it.</p>
          <ul className={styles.library} aria-label="Library documents">
            {documents.map(({ id, title, passages }) => (
              <li key={id}>
                <details>
                  <summary>{title}</summary>
                  {passages.map(({ location, text }) => (
                    <section key={location} className={styles.section}>
                      <h3 className={styles.title}>{location}</h3>
                      <p className={styles.text}>{text}</p>
                    </section>
                  ))}
                </details>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}
