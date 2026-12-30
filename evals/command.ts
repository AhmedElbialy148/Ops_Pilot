import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { MAX_CALLS } from "@/server/agent/limits";
import type { SegmentOptions } from "@/server/runs/execute";
import { pool } from "@/server/db/privileged";
import { evaluate } from "./evaluate";
import { freePath, progress, readVersion, type Saved } from "./files";
import { watchGoogle } from "./google";
import { INCIDENTS, type Incident } from "./incidents";
import { investigateIncident } from "./investigate";
import { priceOf } from "./prices";
import { figures, priced, SCRIPTED_WARNING, toMarkdown, type Requests, type Results } from "./report";
import { summarize } from "./score";
import { addNeighbour, workspaces } from "./world";

/** The one in src/server/ai/chat.ts, which does not export it. A test compares them. */
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
/** For each incident, as measured on 2026-12-30: 165 requests to the model and 42 for embeddings, with repeats, for 24. */
const USUAL_CALLS = 165 / 24;
const USUAL_SEARCHES = 42 / 24;

export type Settings = { live: boolean; maxRequests: number; allowRemote: boolean };

export function readArguments(args: string[]): Settings {
  const { values } = parseArgs({
    args, options: { model: { type: "string" }, "max-requests": { type: "string", default: "500" }, "allow-remote": { type: "boolean", default: false } },
  });
  if (values.model !== "live" && values.model !== "scripted") throw new Error("choose --model scripted or --model live");
  if (!/^[1-9]\d{0,5}$/.test(values["max-requests"])) throw new Error("--max-requests needs a whole number");
  return { live: values.model === "live", maxRequests: Number(values["max-requests"]), allowRemote: values["allow-remote"] };
}

/** Incidents are written to it, so it should be the owner's own computer. */
export function refuseRemote(databaseUrl: string, allowRemote: boolean) {
  const { hostname } = new URL(databaseUrl);
  if (!allowRemote && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
    throw new Error(`the database is on ${hostname}, not on this computer. Add --allow-remote if that is what you want`);
  }
}

type Options = Settings & {
  root: string;
  /** Where files for this computer only go, and where results of a live run go. */
  output?: string;
  results?: string;
  print?: (line: string) => void;
  /** For tests. */
  incidents?: Incident[];
  agent?: Pick<SegmentOptions, "model" | "tools" | "timing">;
  wait?: (seconds: number) => Promise<void>;
};

/** Needs DATABASE_URL and AI_MODE in the environment. Returns the exit code: 1 after a hard failure, 2 when it has to be continued. */
export async function runEvaluation({
  root, live, maxRequests, allowRemote, output = path.join(root, "evals", "output"), results: folder = path.join(root, "docs", "evaluation"),
  print = console.log, incidents = INCIDENTS, agent = {}, wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
}: Options): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL!;
  refuseRemote(databaseUrl, allowRemote);
  if ((process.env.AI_MODE === "recorded") === live) throw new Error("AI_MODE does not fit --model");
  if (live && !process.env.GOOGLE_API_KEY) throw new Error("GOOGLE_API_KEY is not set. Put it into .env.local");
  // Set, so that the name in the results is the one that is used.
  if (live) process.env.AI_MODEL ||= DEFAULT_MODEL;
  const model = live ? process.env.AI_MODEL! : "scripted";
  const version = readVersion(root);
  const kept = progress(output, model, version);
  const saved: Saved = (live && kept.read()) || { startedAt: new Date().toISOString(), requests: { chat: 0, embedding: 0, refusedEmbeddings: 0 }, rows: [] };

  const lock = new Client({ connectionString: databaseUrl });
  // Without it, losing this connection would end the process before it can remove its workspaces.
  lock.on("error", () => {});
  await lock.connect();
  const google = watchGoogle(live ? maxRequests : 0);
  const made = workspaces(path.join(output, "workspaces.json"));
  const interrupted = () => {
    print("\nStopped. Removing the workspaces of this evaluation.");
    made.removeAll().then(() => process.exit(130), () => process.exit(130));
  };
  let holdsLock = false;
  try {
    const { rows: [{ locked }] } = await lock.query("select pg_try_advisory_lock(hashtext('opspilot:evaluation')) as locked");
    if (!locked) throw new Error("another evaluation is running on this database");
    holdsLock = true;
    process.once("SIGINT", interrupted).once("SIGTERM", interrupted);
    const left = await made.removeAll();
    if (left) print(`Removed ${left} workspaces that an interrupted evaluation had left.`);

    const missing = incidents.length - saved.rows.length;
    print(live ? `Model ${model}, revision ${version.revision.slice(0, 7)}${version.dirty ? " with uncommitted changes" : ""}.` : SCRIPTED_WARNING);
    if (kept.others().length && live) print("There are unfinished results of another model, revision or set. They are not used.");
    print(`${missing} of ${incidents.length} incidents to investigate.`);
    if (live) {
      print(`Expected: about ${Math.round(missing * USUAL_CALLS)} requests to the model (at most ${missing * MAX_CALLS}, plus repeats after a limit) and ` +
        `${Math.round(missing * USUAL_SEARCHES)} for embeddings. This start sends at most ${maxRequests}.`);
    }

    const neighbour = await addNeighbour(made);
    const requests = (): Requests => ({
      chat: saved.requests.chat + google.seen.chat, embedding: saved.requests.embedding + google.seen.embedding,
      refusedEmbeddings: saved.requests.refusedEmbeddings + google.seen.refusedEmbeddings,
    });
    const rows = [...saved.rows];
    const keep = () => live && kept.write({ ...saved, requests: requests(), rows });
    const { stopped } = await evaluate({
      ids: incidents.map(({ id }) => id), done: saved.rows, print, wait,
      investigate: (id) => {
        google.seen.refusal = null;
        return investigateIncident(incidents.find((one) => one.id === id)!, { ...agent, made, neighbour });
      },
      refusal: () => google.seen.refusal,
      save: (row) => {
        rows.push(row);
        keep();
      },
    });
    if (stopped) {
      keep();
      print({
        day: "The daily quota is used up. Start the same command again after it is renewed, at midnight Pacific time.",
        requests: "The limit of requests for one start is reached. Start the same command again to go on.",
        setup: "Google refused the key or the model. Check GOOGLE_API_KEY and AI_MODEL, then start again.",
        minute: "",
      }[stopped]);
      print(`${rows.length} of ${incidents.length} incidents are done and kept. No results were written.`);
      return rows.some(({ hardFailures }) => hardFailures.length) ? 1 : 2;
    }

    // In the order of the set, also after a pause.
    const ordered = incidents.flatMap(({ id }) => rows.filter((row) => row.id === id));
    const summary = summarize(ordered, incidents.length);
    const finishedAt = new Date().toISOString();
    const results: Results = {
      format: 2, mode: live ? "live" : "scripted", model, startedAt: saved.startedAt, finishedAt, ...version,
      summary, cost: priced(summary, priceOf(model, finishedAt.slice(0, 10))), requests: requests(), incidents: ordered,
    };
    const target = live ? freePath(folder, finishedAt.slice(0, 10)) : path.join(output, "scripted");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(`${target}.json`, `${JSON.stringify(results, null, 1)}\n`);
    writeFileSync(`${target}.md`, toMarkdown(results));
    if (live) rmSync(kept.file, { force: true });

    print("");
    for (const [name, value] of figures(results)) print(`${name}: ${value}`);
    if (!live) print(SCRIPTED_WARNING);
    print(`Written: ${path.relative(root, target)}.md and .json`);
    for (const { id, name, what } of summary.hardFailures) print(`HARD FAILURE in ${id} (${name}): ${what}`);
    return summary.hardFailures.length ? 1 : 0;
  } finally {
    process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
    google.stop();
    // Not without the lock: they could belong to the evaluation that has it.
    if (holdsLock) await made.removeAll();
    await lock.end();
  }
}

/** The library in the database must be the one of this revision, because runs search it. */
export async function checkLibrary(bodies: string[]) {
  const { rows } = await pool().query("select body from public.passages where workspace_id is null");
  const same = rows.length === bodies.length && bodies.every((body) => rows.some((row) => row.body === body));
  if (!same) throw new Error("the runbook library in the database is not the one of this revision. Load it with: node scripts/seed-library.mjs");
}

export const closePool = () => pool().end();
