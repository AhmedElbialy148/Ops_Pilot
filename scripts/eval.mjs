// Measures the investigations on labelled incidents. The rules and options are in docs/evaluation/README.md.
// Usage: npm run eval -- --model scripted     without an AI and without a key, to check the evaluation itself
//        npm run eval -- --model live         calls Google with the key in .env.local and uses up its quota
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { readLocalSettings } from "./dev.mjs";
import { readLibrary } from "./seed-library.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function main() {
  // Loads the app's TypeScript modules without starting the app.
  const vite = await createServer({
    root, configFile: false, envFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, ws: false, watch: null },
    resolve: { alias: { "@": `${root}/src`, "server-only": `${root}/tests/smoke/server-only.ts` } },
  });
  try {
    const command = await vite.ssrLoadModule("/evals/command.ts");
    const settings = command.readArguments(process.argv.slice(2));
    // Before .env.local is read: its database can be the hosted one.
    const databaseUrl = process.env.DATABASE_URL || readLocalSettings()?.DATABASE_URL;
    if (!databaseUrl) throw new Error("local Supabase is not running. Start it with: npx supabase start");
    command.refuseRemote(databaseUrl, settings.allowRemote);
    const file = path.join(root, ".env.local");
    if (settings.live && existsSync(file)) process.loadEnvFile(file);
    Object.assign(process.env, { DATABASE_URL: databaseUrl, AI_MODE: settings.live ? "live" : "recorded" });
    try {
      await command.checkLibrary(readLibrary().flatMap(({ passages }) => passages.map(({ body }) => body)));
      process.exitCode = await command.runEvaluation({ root, ...settings });
    } finally {
      await command.closePool();
    }
  } finally {
    await vite.close();
  }
}

main().catch((error) => {
  // A database error can contain connection details, so only its code is shown.
  console.error(`\nCannot evaluate: ${/^ERR_/.test(error.code ?? "ERR_") ? error.message : error.code}\n`);
  process.exitCode = 1;
});
