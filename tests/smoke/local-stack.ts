import { applyMigrations, readLocalSettings } from "../../scripts/dev.mjs";

export default function setup() {
  const settings = readLocalSettings();
  if (!settings) throw new Error("Local Supabase is not running. Start it with: npx supabase start");
  applyMigrations();
  Object.assign(process.env, settings);
}
