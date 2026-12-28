// Records the example investigation that every new guest workspace starts with, into content/sample-investigation.json.
// It breaks a part of the shop that the demo cannot break, runs one real investigation of it on the local database, and
// copies what was saved. Read the result before you commit it: every guest sees it.
// Usage: node --env-file=.env.local scripts/record-sample.mjs     Calls the real provider and uses up its allowance.
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import { aiSettings, readLocalSettings } from "./dev.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const SERVICE = "checkout-service";

// As in src/server/demo-shop/scenarios.ts: never name the cause, and only the broken service logs errors.
const LOGS = [
  [1710, "info", SERVICE, "Started version 7.5.0", { instance: "checkout-1" }],
  [1702, "info", SERVICE, "Started version 7.5.0", { instance: "checkout-2" }],
  [1500, "info", SERVICE, "memory: heap=148MB limit=512MB entries=9120", { instance: "checkout-1" }],
  [1080, "info", SERVICE, "memory: heap=263MB limit=512MB entries=31480", { instance: "checkout-1" }],
  [660, "info", SERVICE, "memory: heap=377MB limit=512MB entries=53900", { instance: "checkout-1" }],
  [420, "info", "storefront", "Traffic: 312 baskets a minute, 305 at this time yesterday"],
  [288, "warn", SERVICE, "Garbage collection paused requests for 1840ms", { instance: "checkout-1" }],
  [262, "error", SERVICE, "POST /checkout failed for ord_8804: no answer within 5000ms", { instance: "checkout-1" }],
  [241, "error", SERVICE, "POST /checkout failed for ord_8807: no answer within 5000ms", { instance: "checkout-1" }],
  [230, "info", SERVICE, "memory: heap=489MB limit=512MB entries=75210", { instance: "checkout-1" }],
  [214, "info", "payment-service", "Payment pay_69981 captured in 205ms"],
  [205, "error", SERVICE, "Could not price basket bsk_3312: allocation failed", { instance: "checkout-1" }],
  [186, "error", SERVICE, "POST /checkout failed for ord_8811: allocation failed", { instance: "checkout-1" }],
  [171, "warn", "storefront", "Checkout page shown again to 26 shoppers"],
  [158, "error", SERVICE, "Health check /ready failed: no answer within 2000ms", { instance: "checkout-1" }],
  [143, "fatal", SERVICE, "Container checkout-1 ended with exit code 137, starting it again"],
  [131, "info", SERVICE, "memory: heap=61MB limit=512MB entries=0", { instance: "checkout-1" }],
  [112, "error", SERVICE, "POST /checkout failed for ord_8816: allocation failed", { instance: "checkout-2" }],
  [94, "error", SERVICE, "Could not price basket bsk_3329: allocation failed", { instance: "checkout-2" }],
  [77, "error", SERVICE, "POST /checkout failed for ord_8820: no answer within 5000ms", { instance: "checkout-2" }],
  [59, "info", "payment-database", "checkpoint complete: wrote 198 buffers, 1.1 s"],
  [41, "error", SERVICE, "Health check /ready failed: no answer within 2000ms", { instance: "checkout-2" }],
  [18, "fatal", SERVICE, "Container checkout-2 ended with exit code 137, starting it again"],
];
const CHANGES = [
  [29, SERVICE, "deploy", "checkout-service 7.5.0", "Keep the price of every basket in memory, so that the total shows faster"],
  [95, "storefront", "config", "cfg-8790", "Show the delivery date on the product page"],
  [410, "payment-service", "deploy", "payment-service 3.13.0", "Send receipts in the shopper's language"],
];

async function main() {
  const settings = readLocalSettings();
  if (!settings) throw new Error("local Supabase is not running. Start it with: npx supabase start");
  const { AI_MODE } = aiSettings();
  Object.assign(process.env, settings, { AI_MODE });

  // Loads the app's TypeScript modules without starting the app.
  const vite = await createServer({
    root, configFile: false, envFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, ws: false, watch: null },
    resolve: { alias: { "@": `${root}/src`, "server-only": `${root}/tests/smoke/server-only.ts` } },
  });
  const load = (path) => vite.ssrLoadModule(`/src/server/${path}.ts`);
  const { pool } = await load("db/privileged");
  let workspaceId;
  try {
    const { storeBatch } = await load("intake/intake");
    const { advanceRun } = await load("runs/execute");
    const { rows: [project] } = await pool().query(
      `with workspace as (insert into public.workspaces (kind, expires_at) values ('guest', now() + interval '1 hour') returning id)
       insert into public.projects (workspace_id, name, kind) select id, 'Demo shop', 'demo' from workspace returning id, workspace_id`);
    workspaceId = project.workspace_id;

    const now = Date.now();
    const before = (seconds) => new Date(now - seconds * 1000).toISOString();
    const { opened: [incidentId] } = await storeBatch(pool(), project.id, {
      batchId: "sample",
      logs: LOGS.map(([ago, level, service, message, attributes = {}]) => ({ timestamp: before(ago), level, service, message, attributes })),
      changes: CHANGES.map(([ago, service, kind, reference, summary]) => ({ timestamp: before(ago * 60), service, kind, reference, summary })),
    });
    const { rows: [run] } = await pool().query(
      `with investigation as (
         insert into public.investigations (workspace_id, incident_id) values ($1, $2) returning id, workspace_id)
       insert into public.runs (workspace_id, investigation_id, kind)
       select workspace_id, id, 'initial' from investigation returning id`, [workspaceId, incidentId]);
    await advanceRun({ workspaceId, runId: run.id });

    const { rows: [{ status }] } = await pool().query("select status from public.runs where workspace_id = $1 and id = $2", [workspaceId, run.id]);
    // The example has no proposal. Recording one needs a decision first, which this script does not make.
    if (status === "waiting_approval") throw new Error("the run waits for an approval, so it is not finished");
    const sample = await copy(pool(), workspaceId, incidentId, run.id);
    if (sample.run.failure) throw new Error(`the investigation failed: ${sample.run.failure}`);
    if (AI_MODE !== "live") {
      console.log(`${JSON.stringify(sample, null, 1)}\n\nNot written: this was not a real AI model.`);
      return;
    }
    writeFileSync(`${root}/content/sample-investigation.json`, `${JSON.stringify(sample, null, 1)}\n`);
    console.log("Written to content/sample-investigation.json. Read it before you commit it.");
  } finally {
    if (workspaceId) await pool().query("delete from public.workspaces where id = $1", [workspaceId]);
    await pool().end();
    await vite.close();
  }
}

/** What was saved, without IDs: evidence goes by its label. Times are milliseconds after the incident opened. */
async function copy(db, workspaceId, incidentId, runId) {
  const list = async (sql, id) => (await db.query(sql, [workspaceId, id])).rows;
  const [incident] = await list(
    `select i.service, i.severity, i.error_threshold as "errorThreshold", i.window_minutes as "windowMinutes", i.opened_at, i.project_id,
       (select e.details from public.incident_events e where e.incident_id = i.id and e.seq = 1) as opened
     from public.incidents i where i.workspace_id = $1 and i.id = $2`, incidentId);
  const { opened_at, project_id, ...about } = incident;
  const after = (time) => time && time.getTime() - opened_at.getTime();
  const timed = (rows) => rows.map(({ time, ...row }) => ({ at: after(time), ...row }));

  const evidence = await list(
    `select id, label, kind, locator, snapshot, occurred_at as time from public.evidence
     where workspace_id = $1 and run_id = $2 order by kind, substr(label, 2)::int`, runId);
  const label = new Map(evidence.map((item) => [item.id, item.label]));
  const labels = (ids) => ids.map((id) => label.get(id));
  const [run] = await list(
    `select partial, notices, failure, model_calls as "modelCalls", input_tokens as "inputTokens", output_tokens as "outputTokens",
       calls_without_usage as "callsWithoutUsage", created_at, started_at, finished_at from public.runs where workspace_id = $1 and id = $2`, runId);
  const { created_at, started_at, finished_at, ...result } = run;
  const findings = await list(
    `select f.position, f.title, f.component, f.cause_category as "causeCategory", f.qualifier, f.explanation, f.next_check as "nextCheck",
       (select jsonb_object_agg(e.label, l.relation) from public.finding_evidence l join public.evidence e on e.id = l.evidence_id
        where l.finding_id = f.id) as cites
     from public.findings f where f.workspace_id = $1 and f.run_id = $2 order by f.position`, runId);
  const events = await list(
    `select event_key as key, type, data, created_at as time from public.run_events where workspace_id = $1 and run_id = $2 order by seq`, runId);
  const toolCalls = await list(
    `select call_key as "callKey", attempt, tool, arguments, status, summary, duration_ms as "durationMs", evidence_ids, created_at as time
     from public.tool_calls where workspace_id = $1 and run_id = $2 order by created_at`, runId);
  return {
    recordedOn: new Date().toISOString().slice(0, 10),
    incident: about,
    logs: timed(await list(
      `select occurred_at as time, level, service, message, attributes from public.log_events
       where workspace_id = $1 and project_id = $2 order by occurred_at`, project_id)),
    changes: timed(await list(
      `select occurred_at as time, service, kind, reference, summary from public.change_events
       where workspace_id = $1 and project_id = $2 order by occurred_at`, project_id)),
    run: { createdAt: after(created_at), startedAt: after(started_at), finishedAt: after(finished_at), ...result },
    // Undefined fields are not written. The ID of a finding is one: its key tells which finding it is.
    events: timed(events).map(({ data: { evidenceIds, ...data }, ...event }) => ({
      ...event, data: { ...data, id: undefined }, ...(evidenceIds && { evidence: labels(evidenceIds) }),
    })),
    toolCalls: timed(toolCalls).map(({ evidence_ids, ...call }) => ({ ...call, evidence: labels(evidence_ids) })),
    evidence: timed(evidence).map((item) => ({ ...item, id: undefined })),
    findings,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`\nCannot record the example: ${error.message}\n`);
    process.exitCode = 1;
  });
}
