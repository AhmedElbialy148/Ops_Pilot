import "server-only";

export class MissingSettingError extends Error {
  constructor(readonly setting: string) {
    super(`Missing setting ${setting}. See .env.example.`);
    this.name = "MissingSettingError";
  }
}

function required(name: string, value: string | undefined): string {
  if (!value) throw new MissingSettingError(name);
  return value;
}

// NEXT_PUBLIC_ names must be written out in full so that Next.js can replace them.
export const env = {
  supabaseUrl: () => required("NEXT_PUBLIC_SUPABASE_URL", process.env.NEXT_PUBLIC_SUPABASE_URL),
  publishableKey: () =>
    required("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY),
  secretKey: () => required("SUPABASE_SECRET_KEY", process.env.SUPABASE_SECRET_KEY),
  databaseUrl: () => required("DATABASE_URL", process.env.DATABASE_URL),
  addressHashSecret: () => required("ADDRESS_HASH_SECRET", process.env.ADDRESS_HASH_SECRET),
};
