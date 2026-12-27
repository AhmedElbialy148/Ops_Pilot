import { applyMigrations, readLocalSettings } from "../../scripts/dev.mjs";
import { seedLibrary } from "../../scripts/seed-library.mjs";

export default async function setup() {
  const settings = readLocalSettings();
  if (!settings) throw new Error("Local Supabase is not running. Start it with: npx supabase start");
  applyMigrations();
  await seedLibrary(settings.DATABASE_URL!);
  // Tests never call an AI provider. Recorded replies stand in for it.
  Object.assign(process.env, settings, { AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on" });
}
