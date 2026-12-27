// A server that advances one run and can be killed at a chosen moment. Started by inOwnProcess() in helpers.ts.
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createServer } from "vite";

const { run, kill } = JSON.parse(process.argv[2]);
const MOMENTS = {
  "save a step": /insert into "langgraph"\.checkpoint_writes/i,
  "save the state": /insert into "langgraph"\.checkpoints/i,
  "save a tool call": /insert into public\.tool_calls/,
  "end the run": /update public\.runs set status = \$3/,
};

const seen = {};
const { query } = pg.Client.prototype;
pg.Client.prototype.query = function (...args) {
  const text = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
  for (const [moment, pattern] of Object.entries(MOMENTS)) {
    if (!pattern.test(text)) continue;
    seen[moment] = (seen[moment] ?? 0) + 1;
    if (kill?.before === moment && kill.nth === seen[moment]) {
      writeSync(1, "killed");
      process.kill(process.pid, "SIGKILL");
    }
  }
  return query.apply(this, args);
};

const root = fileURLToPath(new URL("../..", import.meta.url));
const vite = await createServer({
  root, configFile: false, envFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, ws: false, watch: null },
  resolve: { alias: { "@": `${root}/src`, "server-only": `${root}/tests/smoke/server-only.ts` } },
});
const { advanceRun } = await vite.ssrLoadModule("/src/server/runs/execute.ts");
const { pool } = await vite.ssrLoadModule("/src/server/db/privileged.ts");
await advanceRun(run);
console.log(JSON.stringify(seen));
await pool().end();
await vite.close();
