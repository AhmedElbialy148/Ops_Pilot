import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { register } from "@/instrumentation";

const REQUIRED = [
  "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "DATABASE_URL", "ADDRESS_HASH_SECRET",
];

function watch() {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  return { exit, text: () => log.mock.calls.flat().join("\n") };
}

beforeEach(() => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("VERCEL", "");
  for (const name of REQUIRED) vi.stubEnv(name, "secret-value");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("starts when every required setting has a value", async () => {
  const { exit, text } = watch();
  await register();
  expect(exit).not.toHaveBeenCalled();
  expect(text()).toBe("");
});

it.each(REQUIRED)("stops when %s is missing, and names only that one", async (name) => {
  const { exit, text } = watch();
  vi.stubEnv(name, "");
  await register();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(text().match(/^ {2}- .+$/gm)).toEqual([`  - ${name}`]);
  expect(text()).toContain("npm run dev:local");
  expect(text()).not.toContain("secret-value");
});

it("lists every missing setting at once", async () => {
  const { text } = watch();
  for (const name of REQUIRED) vi.stubEnv(name, "");
  await register();
  expect(text().match(/^ {2}- .+$/gm)).toEqual(REQUIRED.map((name) => `  - ${name}`));
});

it("only reports it on Vercel, where a function that exits is started again", async () => {
  const { exit, text } = watch();
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("DATABASE_URL", "");
  await register();
  expect(text()).toContain("DATABASE_URL");
  expect(exit).not.toHaveBeenCalled();
});
