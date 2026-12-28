import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { env, MissingSettingError } from "@/server/db/env";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["NEXT_PUBLIC_SUPABASE_URL", env.supabaseUrl], ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", env.publishableKey],
  ["SUPABASE_SECRET_KEY", env.secretKey], ["DATABASE_URL", env.databaseUrl], ["ADDRESS_HASH_SECRET", env.addressHashSecret],
])("reads %s each time it is needed", (name, read) => {
  for (const value of ["first", "second"]) {
    vi.stubEnv(name, value);
    expect(read()).toBe(value);
  }
  vi.stubEnv(name, "");
  expect(read).toThrow(new MissingSettingError(name));
});

// Next.js replaces these while it builds, which no test of the source at run time would notice.
it("no source file writes out a public setting, whose value the build would keep", () => {
  const src = fileURLToPath(new URL("../../src", import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.(ts|tsx|js|mjs)$/.test(file));
  expect(files.length).toBeGreaterThan(50);
  const inlined = /process\s*\.\s*env\s*(\.\s*|\[\s*["'`])NEXT_PUBLIC_[A-Z]/;
  expect(inlined.test("process.env.NEXT_PUBLIC_SUPABASE_URL")).toBe(true);
  expect(files.filter((file) => inlined.test(readFileSync(path.join(src, file), "utf8")))).toEqual([]);
});
