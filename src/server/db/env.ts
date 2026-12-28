import "server-only";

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
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new MissingSettingError(name);
  return value;
}

export const env = {
  supabaseUrl: () => required("NEXT_PUBLIC_SUPABASE_URL"),
  publishableKey: () => required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
  secretKey: () => required("SUPABASE_SECRET_KEY"),
  databaseUrl: () => required("DATABASE_URL"),
  addressHashSecret: () => required("ADDRESS_HASH_SECRET"),
};
