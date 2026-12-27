import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { Browser, removeCreatedGuests } from "../access/helpers";
import { owner, started } from "../runs/helpers";
import { getRuns, listed, tracePage } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

it("lists only the runs of the member's own workspace, also with a cursor or filter from elsewhere", async () => {
  const [me, stranger] = [await owner(), await owner()];
  const theirsBefore = (await listed(stranger)).items.map((run) => run.id);
  const mine = [await started(me), await started(me, "sign-in")].map((run) => run.id);
  expect((await listed(me)).items.map((run) => run.id)).toEqual(expect.arrayContaining(mine));

  const { nextCursor } = await listed(me, "?limit=1");
  expect(nextCursor).not.toBeNull();
  for (const query of ["", "?status=queued", `?cursor=${nextCursor}`, "?limit=100"]) {
    const ids = (await listed(stranger, query)).items.map((run) => run.id);
    expect(ids.filter((id) => !theirsBefore.includes(id)), query).toEqual([]);
  }
});

it("answers the same for another workspace's run as for one that does not exist", async () => {
  const [me, stranger] = [await owner(), await owner()];
  const run = await started(me);
  expect(await tracePage(me, run.id)).toContain("Nothing has happened yet.");
  for (const id of [run.id, randomUUID(), "not-an-id", "' or 1=1 --"]) {
    await expect(tracePage(stranger, id), id).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  }
  await expect(tracePage({ browser: new Browser() }, run.id)).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) });
  expect((await getRuns({ browser: new Browser() })).status).toBe(401);
});
