// Creates the owner account and its permanent workspace. Usage: npm run create-owner
// Uses the hosted project when NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY and DATABASE_URL are set,
// otherwise the local stack. Reads OWNER_EMAIL and OWNER_PASSWORD, or asks for them. Safe to run again.
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { applyMigrations, readLocalSettings } from "./dev.mjs";

const NEEDED = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SECRET_KEY", "DATABASE_URL"];
const MIN_PASSWORD = 12;

class SetupError extends Error {}

/** A hosted project when its settings are given, otherwise the local stack. Never a mix of both. */
function settings() {
  const missing = NEEDED.filter((name) => !process.env[name]);
  if (missing.length === 0) return process.env;
  if (missing.length < NEEDED.length) throw new SetupError(`Missing setting ${missing.join(", ")}.`);
  const local = readLocalSettings();
  if (!local) throw new SetupError("Local Supabase is not running. Start it with: npx supabase start");
  applyMigrations();
  return local;
}

async function ask(name, question, hidden = false) {
  if (process.env[name]) return process.env[name];
  if (!process.stdin.isTTY) throw new SetupError(`Set ${name}.`);
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: hidden ? silent : process.stdout, terminal: true });
  try {
    return await input.question("");
  } finally {
    input.close();
    if (hidden) process.stdout.write("\n");
  }
}

async function main() {
  const target = settings();
  // Shown before any question, so that a password is not typed for the wrong project.
  const host = new URL(target.NEXT_PUBLIC_SUPABASE_URL).host;
  console.log(`Target: ${host} (database: ${new URL(target.DATABASE_URL).host})`);
  const email = (await ask("OWNER_EMAIL", "Owner email: ")).trim().toLowerCase();
  const db = new pg.Client({ connectionString: target.DATABASE_URL });
  await db.connect();
  try {
    const { rows } = await db.query(
      `select u.id, m.role from auth.users u left join public.memberships m on m.user_id = u.id
       where lower(u.email) = $1`,
      [email],
    );
    if (rows.some((row) => row.role === "owner")) {
      console.log("The owner account already exists. Nothing was changed.");
      return;
    }
    if (rows.length > 0) {
      // Someone else may have registered this address and know its password.
      throw new SetupError("Another account already uses this email. Delete it in Supabase, then run this again.");
    }
    const password = await ask("OWNER_PASSWORD", `Password (at least ${MIN_PASSWORD} characters): `, true);
    if (password.length < MIN_PASSWORD) throw new SetupError(`Use at least ${MIN_PASSWORD} characters for the password.`);

    const { auth } = createClient(target.NEXT_PUBLIC_SUPABASE_URL, target.SUPABASE_SECRET_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw new SetupError(`Supabase did not create the account (${error.code ?? error.name}).`);
    try {
      await db.query("select private.create_workspace($1, 'owner')", [data.user.id]);
    } catch (cause) {
      await auth.admin.deleteUser(data.user.id);
      throw cause;
    }
    console.log(`Owner account created on ${host}. Sign in at /sign-in.`);
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  // Other messages can contain connection details.
  const reason = error instanceof SetupError ? error.message : `unexpected error (${error?.code ?? error?.name}).`;
  console.error(`\nCannot create the owner: ${reason}\n`);
  process.exitCode = 1;
});
