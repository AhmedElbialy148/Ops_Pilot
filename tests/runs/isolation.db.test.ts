import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { as, owner, started, stored } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const everythingIn = async (workspaceId: string) =>
  (await pool().query(
    `select (select jsonb_agg(to_jsonb(r) order by r.id) from public.runs r where r.workspace_id = $1) as runs,
            (select jsonb_agg(to_jsonb(e) order by e.run_id, e.seq) from public.run_events e where e.workspace_id = $1) as events,
            (select jsonb_agg(to_jsonb(i) order by i.id) from public.incidents i where i.workspace_id = $1) as incidents`, [workspaceId])).rows[0];

it("shows another workspace's run and incident as if they did not exist, and changes nothing", async () => {
  const [me, stranger] = [await owner(), await owner()];
  const run = await started(me);
  const before = await everythingIn(me.workspaceId);
  const act = as(stranger);
  for (const [id, incidentId] of [[run.id, run.incidentId], [randomUUID(), randomUUID()], ["not-an-id", "not-an-id"], ["' or 1=1 --", "' or 1=1 --"]] as const) {
    for (const [name, reply, detail] of [
      ["read", await act.read(id), "Investigation not found."], ["events", await act.events(id), "Investigation not found."],
      ["cancel", await act.cancel(id), "Investigation not found."],
      ["ask", await act.ask(id === run.id ? run.investigationId : id, "Why?"), "Investigation not found."], ["start", await act.start(incidentId), "Incident not found."],
    ] as const) {
      expect(reply.status, `${name} ${id}`).toBe(404);
      expect(reply.headers.get("content-type")).toBe("application/problem+json");
      expect(await reply.json()).toMatchObject({ code: "not_found", detail });
    }
  }
  expect(act.scheduled()).toEqual([]);
  expect(await everythingIn(me.workspaceId)).toEqual(before);
  // Its own member can do all of it.
  expect((await as(me).read(run.id)).status).toBe(200);
  expect((await as(me).cancel(run.id)).status).toBe(200);
});

it("refuses someone who is not signed in", async () => {
  const run = await started(await owner());
  const nobody = as({ browser: new (await import("../access/helpers")).Browser() } as Guest);
  for (const reply of [await nobody.read(run.id), await nobody.events(run.id), await nobody.cancel(run.id), await nobody.start(run.incidentId),
    await nobody.ask(run.investigationId, "Why?")]) {
    expect(reply.status).toBe(401);
  }
  expect((await stored(run.id)).status).toBe("queued");
});
