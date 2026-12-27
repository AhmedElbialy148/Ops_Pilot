import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { searchKnowledge } from "@/server/knowledge/search";
import { newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { embeddingReply, fakeGoogle, find, meaningSearchesUsed } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

let guest: Guest;
let requests: unknown[];

beforeEach(async () => {
  guest = await newGuest();
  requests = fakeGoogle(() => embeddingReply());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(removeCreatedGuests);

const setUsed = (used: number) =>
  pool().query("update public.workspaces set embedded_searches_used = $2 where id = $1", [guest.workspaceId, used]);

it.each(["off", "", "true", "ON", undefined])("a guest gets keyword results and no AI call while live runs are %s", async (value) => {
  vi.stubEnv("GUEST_RUNS_ENABLED", value);
  const { items, degraded } = await find("ENOTFOUND");
  expect(degraded).toBe(true);
  expect(items.length).toBeGreaterThan(0);
  expect(requests).toHaveLength(0);
  expect(await meaningSearchesUsed(guest.workspaceId)).toBe(0);
});

it("a guest's 30th search uses meaning, and the 31st does not", async () => {
  await setUsed(29);
  expect((await find("ENOTFOUND")).degraded).toBe(false);
  expect(requests).toHaveLength(1);
  const { items, degraded } = await find("ENOTFOUND");
  expect(degraded).toBe(true);
  expect(items.length).toBeGreaterThan(0);
  expect(requests).toHaveLength(1);
  expect(await meaningSearchesUsed(guest.workspaceId)).toBe(30);
});

it("simultaneous searches cannot pass the limit together", async () => {
  await setUsed(29);
  const results = await Promise.all(Array.from({ length: 4 }, () => find("ENOTFOUND")));
  expect(results.filter(({ degraded }) => !degraded)).toHaveLength(1);
  expect(requests).toHaveLength(1);
  expect(await meaningSearchesUsed(guest.workspaceId)).toBe(30);
});

it("the owner is not limited", async () => {
  vi.stubEnv("GUEST_RUNS_ENABLED", "off");
  await setUsed(30);
  const { degraded } = await searchKnowledge({ workspaceId: guest.workspaceId, role: "owner" }, { q: "ENOTFOUND" });
  expect(degraded).toBe(false);
  expect(requests).toHaveLength(1);
  expect(await meaningSearchesUsed(guest.workspaceId)).toBe(30);
});
