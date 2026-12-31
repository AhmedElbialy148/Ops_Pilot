import "server-only";
import { missingSettings } from "@/server/db/env";

/** Without these settings nearly every request fails, and visitors see only "Something went wrong". */
export function stopIfSettingsAreMissing(): void {
  const missing = missingSettings();
  if (missing.length === 0) return;
  console.error(
    [
      "",
      `Cannot start OpsPilot: ${missing.length === 1 ? "a setting is" : "settings are"} missing.`,
      ...missing.map((name) => `  - ${name}`),
      "To run on this computer, use: npm run dev:local. It fills them in, and needs Docker.",
      "To use a hosted Supabase project, set them in .env.local. See .env.example and README.md.",
      "",
    ].join("\n"),
  );
  // A hosted function that exits is only started again. There, the message is in the log and /api/health answers 503.
  if (!process.env.VERCEL) process.exit(1);
}
