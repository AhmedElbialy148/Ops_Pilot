import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { aiSettings, dailyRuns } from "../../scripts/dev.mjs";
import { removeCreatedGuests } from "../access/helpers";
import { as, borrowDailyCount, decided, guest, readRun, received, started } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

it("a guest's run completes with the settings of dev:local on a clean checkout, without an AI key", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "opspilot-"));
  const giveBack = await borrowDailyCount();
  try {
    // An empty folder has no .env.local, like a clean checkout.
    const settings = { ...aiSettings({}, folder), ...dailyRuns({}, folder) };
    expect(settings).toEqual({ AI_MODE: "recorded", GUEST_RUNS_ENABLED: "on", GUEST_RUNS_PER_DAY: "1000" });
    for (const [name, value] of Object.entries({ ...settings, GOOGLE_API_KEY: undefined })) vi.stubEnv(name, value);
    const me = await guest();
    const run = await started(me);
    expect(run.runsLeft).toBe(2);
    expect((await received(await as(me).events(run.id))).at(-1)!.data).toEqual({ status: "waiting_approval" });
    await decided(me, run.id);
    expect((await received(await as(me).events(run.id))).at(-1)!.data).toEqual({ status: "completed" });
    expect((await readRun(me, run.id)).findings).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    await giveBack();
    rmSync(folder, { recursive: true });
  }
  // It first waits for the tests of the limits, which use the same count.
}, 90_000);
