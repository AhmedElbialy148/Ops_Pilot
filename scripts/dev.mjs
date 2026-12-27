// Starts the local Supabase stack and the app. Usage: npm run dev:local
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

function supabase(args, stdio = "pipe") {
  const pkg = require.resolve("supabase/package.json");
  const bin = require(pkg).bin;
  const entry = path.join(path.dirname(pkg), typeof bin === "string" ? bin : bin.supabase);
  return spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: "utf8", stdio });
}

/** Settings of the running local stack, or null when it is not running. */
export function readLocalSettings() {
  const result = supabase(["status", "-o", "env"]);
  if (result.status !== 0) return null;
  const values = Object.fromEntries(
    [...result.stdout.matchAll(/^([A-Z_]+)="?(.*?)"?\r?$/gm)].map((m) => [m[1], m[2]]),
  );
  const settings = {
    NEXT_PUBLIC_SUPABASE_URL: values.API_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: values.PUBLISHABLE_KEY ?? values.ANON_KEY,
    SUPABASE_SECRET_KEY: values.SECRET_KEY ?? values.SERVICE_ROLE_KEY,
    DATABASE_URL: values.DB_URL,
    // Not a secret: it only protects addresses stored on this computer.
    ADDRESS_HASH_SECRET: "local-development-only",
  };
  return Object.values(settings).every(Boolean) ? settings : null;
}

/** Brings the running local database up to date. It keeps existing data. */
export function applyMigrations() {
  const result = supabase(["migration", "up"]);
  if (result.status !== 0) {
    throw new Error(
      `database migrations failed. To start again with an empty database, run: npx supabase db reset\n${result.stderr}`,
    );
  }
}

function fail(message) {
  console.error(`\nCannot start OpsPilot: ${message}\n`);
  process.exit(1);
}

function main() {
  if (!existsSync(path.join(root, "node_modules", "next"))) fail("packages are missing. Run: npm ci");
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    fail("Docker is not running. Start Docker Desktop, then try again.");
  }
  let settings = readLocalSettings();
  if (!settings) {
    console.log("Starting local Supabase. The first start downloads images and can take several minutes.");
    if (supabase(["start"], "inherit").status !== 0) fail("local Supabase did not start. See the output above.");
    settings = readLocalSettings();
    if (!settings) fail("local Supabase started, but its settings could not be read.");
  }
  try {
    applyMigrations();
  } catch (error) {
    fail(error.message);
  }
  const port = process.env.PORT ?? "3100";
  const app = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "dev", "-p", port], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...settings },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => app.kill(signal));
  app.on("exit", (code) => process.exit(code ?? 0));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
