// Starts the local Supabase stack and the app. Usage: npm run dev:local
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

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

/** What Next.js will read from its settings files. The first file that has a value wins. */
function settingsFiles(folder) {
  const files = [".env.development.local", ".env.local", ".env.development", ".env"].map((name) => path.join(folder, name));
  return Object.assign({}, ...files.filter((file) => existsSync(file)).reverse().map((file) => parseEnv(readFileSync(file, "utf8"))));
}

/**
 * AI settings for this computer only. A value in the process environment wins over the settings files. Without a key,
 * recorded replies are used.
 * @param {Record<string, string | undefined>} environment
 */
export function aiSettings(environment = process.env, folder = root) {
  const given = { ...settingsFiles(folder), ...environment };
  return {
    AI_MODE: given.AI_MODE || (given.GOOGLE_API_KEY ? "live" : "recorded"),
    GUEST_RUNS_ENABLED: given.GUEST_RUNS_ENABLED || "on",
  };
}

/**
 * The hosted limit of guest runs in a day protects a shared AI key. On this computer, tests and repeated tries would use
 * it up within minutes.
 * @param {Record<string, string | undefined>} environment
 */
export function dailyRuns(environment = process.env, folder = root) {
  return { GUEST_RUNS_PER_DAY: environment.GUEST_RUNS_PER_DAY || settingsFiles(folder).GUEST_RUNS_PER_DAY || "1000" };
}

function fail(message) {
  console.error(`\nCannot start OpsPilot: ${message}\n`);
  process.exit(1);
}

async function main() {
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
  try {
    // Loaded here, because it needs the packages checked above.
    const { seedLibrary } = await import("./seed-library.mjs");
    await seedLibrary(settings.DATABASE_URL);
  } catch (error) {
    fail(`the library could not be loaded. ${error.message}`);
  }
  // USE_BUILD=1 serves the result of `npm run build`, which is lighter and is what visitors get.
  const port = process.env.PORT ?? "3100";
  const app = spawn(process.execPath, [require.resolve("next/dist/bin/next"), process.env.USE_BUILD === "1" ? "start" : "dev", "-p", port], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...aiSettings(), ...dailyRuns(), ...settings },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => app.kill(signal));
  app.on("exit", (code) => process.exit(code ?? 0));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
