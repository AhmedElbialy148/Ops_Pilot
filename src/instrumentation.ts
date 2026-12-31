/** Next.js runs this once, when a server starts and before it answers. `next build` does not run it. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { stopIfSettingsAreMissing } = await import("@/server/startup");
  stopIfSettingsAreMissing();
}
