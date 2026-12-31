import "server-only";

const REQUIRED = [
  "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "DATABASE_URL", "ADDRESS_HASH_SECRET",
] as const;

export class MissingSettingError extends Error {
  constructor(readonly setting: string) {
    super(`Missing setting ${setting}. See .env.example.`);
    this.name = "MissingSettingError";
  }
}

/**
 * Looked up by name on every call. Written out as process.env.NEXT_PUBLIC_..., Next.js would copy the value that
 * `next build` finds, for example in .env.local, into the build, and starting it with other settings would do nothing.
 */
function required(name: (typeof REQUIRED)[number]): string {
  const value = process.env[name];
  if (!value) throw new MissingSettingError(name);
  return value;
}

/** The names of the required settings that have no value. */
export const missingSettings = (): string[] => REQUIRED.filter((name) => !process.env[name]);

/** A whole number that may be left out. Anything else that is set is ignored. */
function wholeNumber(name: string, usual: number): number {
  const value = process.env[name] ?? "";
  return /^\d{1,9}$/.test(value) ? Number(value) : usual;
}

export const env = {
  supabaseUrl: () => required("NEXT_PUBLIC_SUPABASE_URL"),
  publishableKey: () => required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
  secretKey: () => required("SUPABASE_SECRET_KEY"),
  databaseUrl: () => required("DATABASE_URL"),
  addressHashSecret: () => required("ADDRESS_HASH_SECRET"),
  /** What one connected app may send in a day (UTC). */
  projectLogsPerDay: () => wholeNumber("PROJECT_LOGS_PER_DAY", 50_000),
};
