// Can a LangGraph run continue after its process is killed, through Supabase's transaction pooler?
// Usage: node resume.mjs            (local pooler)
//        SPIKE_DATABASE_URL=... node resume.mjs   (hosted pooler)
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";

const url = process.env.SPIKE_DATABASE_URL ?? "postgresql://postgres.pooler-dev:postgres@127.0.0.1:55429/postgres";
const SCHEMA = process.env.SPIKE_SCHEMA ?? "langgraph_spike";
const pool = new pg.Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10_000 });
pool.on("error", () => {});
const saver = new PostgresSaver(pool, undefined, { schema: SCHEMA });

const log = (thread, step) =>
  pool.query(`insert into ${SCHEMA}.step_log (thread, step, pid) values ($1, $2, $3)`, [thread, step, process.pid]);

function build(thread, killAt) {
  const step = (name) => async () => {
    await log(thread, name);
    if (killAt === name) process.kill(process.pid, "SIGKILL");
    return { done: [name] };
  };
  const State = Annotation.Root({
    done: Annotation({ reducer: (a, b) => a.concat(b), default: () => [] }),
    decision: Annotation(),
  });
  return new StateGraph(State)
    .addNode("one", step("one"))
    .addNode("two", step("two"))
    .addNode("three", step("three"))
    .addNode("approve", async () => ({ decision: interrupt({ question: "approve?" }) }))
    .addNode("act", step("act"))
    .addEdge(START, "one").addEdge("one", "two").addEdge("two", "three")
    .addEdge("three", "approve").addEdge("approve", "act").addEdge("act", END)
    .compile({ checkpointer: saver });
}

async function child([thread, action, killAt]) {
  if (killAt === "first-save") saver.put = async () => process.kill(process.pid, "SIGKILL");
  const graph = build(thread, killAt);
  const config = { configurable: { thread_id: thread }, durability: "sync" };
  let input = { done: [] };
  if (action === "continue") {
    // The rule planned in docs/ARCHITECTURE.md: no checkpoint means start from the input.
    const saved = await saver.getTuple(config);
    input = saved ? null : input;
  }
  if (action === "null-only") input = null;
  if (action === "approve") input = new Command({ resume: "yes" });
  const state = await graph.invoke(input, config);
  console.log(JSON.stringify({ done: state.done, decision: state.decision ?? null, paused: !!state.__interrupt__ }));
  await pool.end();
}

const run = (...args) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), "child", ...args], { env: process.env });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (code, signal) => {
      const line = out.trim().split("\n").at(-1);
      resolve({ code, signal, result: line ? JSON.parse(line) : null, error: err.match(/^\s*(\w*Error)\b.*$/m)?.[0]?.trim() });
    });
  });

const steps = async (thread) =>
  (await pool.query(`select step from ${SCHEMA}.step_log where thread = $1 order by id`, [thread])).rows.map((r) => r.step);

async function killedAt(step) {
  const t = randomUUID();
  const first = await run(t, "start", step);
  const second = await run(t, "continue");
  return { scenario: `killed in ${step}`, firstExit: first.signal ?? first.code, ranInTotal: (await steps(t)).join(" "), after: second.result ?? second.error };
}

async function main() {
  const started = performance.now();
  await pool.query(`drop schema if exists ${SCHEMA} cascade`);
  await saver.setup(); // creates the schema and tables through the pooler
  await saver.setup(); // must be safe to repeat
  await pool.query(`create table ${SCHEMA}.step_log (id bigint generated always as identity, thread text, step text, pid int)`);
  const version = (await pool.query("show server_version")).rows[0].server_version;
  console.log(`Postgres ${version}; ${process.env.SPIKE_DATABASE_URL ? "hosted" : "local"} pooler; schema ${SCHEMA}`);

  const early = async () => {
    const t = randomUUID();
    const first = await run(t, "start", "first-save");
    const naive = await run(t, "null-only");
    const second = await run(t, "continue");
    return { scenario: "killed before first save", firstExit: first.signal ?? first.code, continuingWithNull: naive.error ?? naive.result, ranInTotal: (await steps(t)).join(" "), after: second.result ?? second.error };
  };
  const approval = async () => {
    const t = randomUUID();
    await run(t, "start");
    const killed = await run(t, "approve", "act");
    const again = await run(t, "continue");
    const extra = await run(t, "continue");
    return { scenario: "approved, killed in the action", firstExit: killed.signal ?? killed.code, ranInTotal: (await steps(t)).join(" "), after: again.result ?? again.error, continuedOnceMore: extra.result ?? extra.error };
  };
  const results = await Promise.all([killedAt("one"), killedAt("two"), killedAt("three"), early(), approval()]);
  for (const r of results) console.log(JSON.stringify(r, null, 1));

  const N = 30;
  const many = await Promise.allSettled(
    Array.from({ length: N }, () => {
      const t = randomUUID();
      return build(t).invoke({ done: [] }, { configurable: { thread_id: t }, durability: "sync" });
    }),
  );
  const failed = many.filter((m) => m.status === "rejected");
  console.log(`${N} runs at once through 5 connections: ${N - failed.length} ok, ${failed.length} failed`);
  for (const f of new Set(failed.map((x) => x.reason.message))) console.log("  " + f);
  console.log(`took ${((performance.now() - started) / 1000).toFixed(1)} s`);
  await pool.end();
}

if (process.argv[2] === "child") await child(process.argv.slice(3));
else await main();
