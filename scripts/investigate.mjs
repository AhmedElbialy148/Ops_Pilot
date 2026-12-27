// Runs one investigation of a demo failure on the local database and prints the result. The database is always the local
// one; only the AI settings come from the environment. With a key it calls the real provider and uses up its allowance.
// Usage: node --env-file=.env.local scripts/investigate.mjs <failure>     (or AI_MODE=recorded, without a key)
import { fileURLToPath, pathToFileURL } from "node:url";
import { MemorySaver } from "@langchain/langgraph";
import { createServer } from "vite";
import { aiSettings, readLocalSettings } from "./dev.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

async function main(key) {
  const settings = readLocalSettings();
  if (!settings) throw new Error("local Supabase is not running. Start it with: npx supabase start");
  Object.assign(process.env, settings, { AI_MODE: aiSettings().AI_MODE });

  // Loads the app's TypeScript modules without starting the app.
  const vite = await createServer({
    root, configFile: false, envFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, ws: false, watch: null },
    resolve: { alias: { "@": `${root}/src`, "server-only": `${root}/tests/smoke/server-only.ts` } },
  });
  const load = (path) => vite.ssrLoadModule(`/src/server/${path}.ts`);
  const { pool } = await load("db/privileged");
  let workspaceId;
  try {
    const { SCENARIOS } = await load("demo-shop/scenarios");
    const { breakShop } = await load("demo-shop/shop");
    const { investigate } = await load("agent/investigate");
    const { writeAlone } = await load("agent/store");
    const keys = SCENARIOS.map((scenario) => scenario.key);
    if (!keys.includes(key)) throw new Error(`choose one failure: ${keys.join(", ")}`);

    const { rows: [workspace] } = await pool().query(
      `with workspace as (insert into public.workspaces (kind, expires_at) values ('guest', now() + interval '1 hour') returning id)
       insert into public.projects (workspace_id, name, kind) select id, 'Demo shop', 'demo' from workspace returning workspace_id`);
    workspaceId = workspace.workspace_id;
    const { incident } = await breakShop(workspaceId, key);
    const { rows: [run] } = await pool().query(
      `with investigation as (
         insert into public.investigations (workspace_id, incident_id) values ($1, $2) returning id, workspace_id)
       insert into public.runs (workspace_id, investigation_id, kind)
       select workspace_id, id, 'initial' from investigation returning id`, [workspaceId, incident.id]);

    const started = performance.now();
    const seconds = () => ((performance.now() - started) / 1000).toFixed(1);
    let outcome;
    try {
      outcome = await investigate({
        workspaceId, runId: run.id, checkpointer: new MemorySaver(), write: writeAlone(run.id),
        emit: async ({ type, data }) => {
          if (type !== "step_started" && type !== "tool_started") console.log(`${seconds().padStart(5)} s  ${type}  ${JSON.stringify({ ...data, evidenceIds: undefined })}`);
        },
      });
    } catch (error) {
      if (error.name !== "ChatError") throw error;
      console.log(`Failed: ${error.message}`);
      process.exitCode = 1;
    }
    await print(pool(), workspaceId, run.id);
    console.log(`\n${process.env.AI_MODE} mode, ${seconds()} s${outcome ? `, ${outcome.usage.tokens} tokens counted towards the limit` : ""}`);
  } finally {
    if (workspaceId) await pool().query("delete from public.workspaces where id = $1", [workspaceId]);
    await pool().end();
    await vite.close();
  }
}

async function print(db, workspaceId, runId) {
  const { rows: findings } = await db.query(
    `select f.*, (select jsonb_agg(jsonb_build_object('relation', l.relation, 'label', e.label, 'from', e.locator, 'text', left(e.snapshot, 160))
                    order by l.relation desc, e.kind, e.label)
                  from public.finding_evidence l join public.evidence e on e.id = l.evidence_id where l.finding_id = f.id) as cites
     from public.findings f where f.workspace_id = $1 and f.run_id = $2 order by f.position`, [workspaceId, runId]);
  for (const finding of findings) {
    console.log(`\n${finding.position}. ${finding.title}\n   ${finding.component} / ${finding.cause_category} / ${finding.qualifier}`);
    console.log(`   ${finding.explanation}\n   Next: ${finding.next_check}`);
    for (const { relation, label, from, text } of finding.cites) console.log(`   ${relation} ${label} [${from}] ${text}`);
  }
  const { rows: [run] } = await db.query(
    "select partial, notices, model_calls, input_tokens, output_tokens from public.runs where workspace_id = $1 and id = $2", [workspaceId, runId]);
  console.log(`\nCalls ${run.model_calls}, tokens in ${run.input_tokens ?? "not reported"}, out ${run.output_tokens ?? "not reported"}, partial ${run.partial}`);
  for (const { message } of run.notices) console.log(`Notice: ${message}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv[2]).catch((error) => {
    console.error(`\nCannot investigate: ${error.message}\n`);
    process.exitCode = 1;
  });
}
