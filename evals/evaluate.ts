import type { Refusal } from "./google";
import type { Row } from "./score";

/** In a row, for one incident. A limit that does not name its quota could be that of the day. */
const MAX_WAITS = 3;

type Options = {
  ids: string[];
  /** Results of an earlier start. */
  done: Row[];
  investigate(id: string): Promise<Row>;
  /** Why requests were refused since the last investigation began, if any were. */
  refusal(): Refusal | null;
  /** Called with each result, so that it is kept if this process ends. */
  save(row: Row): void;
  wait(seconds: number): Promise<void>;
  print(line: string): void;
};

/** Investigates what is missing, one incident after the other. `stopped` says why it ended early. */
export async function evaluate({ ids, done, investigate, refusal, save, wait, print }: Options): Promise<{ rows: Row[]; stopped: Refusal["kind"] | null }> {
  const rows = [...done];
  const missing = ids.filter((id) => !done.some((row) => row.id === id));
  for (const id of missing) {
    for (let waits = 0; ; waits++) {
      const row = await investigate(id);
      const refused = isRefused(row) ? refusal() : null;
      // What went wrong for good must not disappear with a run that is repeated.
      if (!refused || row.hardFailures.length) {
        rows.push(row);
        save(row);
        print(`${rows.length}/${ids.length} ${id} ${row.correct ? "correct" : "incorrect"}: ${row.reason} (${(row.durationMs / 1000).toFixed(1)} s)`);
        for (const what of row.hardFailures) print(`  HARD FAILURE in ${id}: ${what}`);
        break;
      }
      if (refused.kind !== "minute") return { rows, stopped: refused.kind };
      if (waits === MAX_WAITS) return { rows, stopped: "day" };
      print(`${id}: a limit of the minute was reached. Starting it again in ${refused.waitSeconds} s.`);
      await wait(refused.waitSeconds);
    }
  }
  return { rows, stopped: null };
}

const isRefused = ({ failure }: Row) => failure === "provider_rate_limited" || failure === "provider_refused";
