import { afterAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { removeCreatedGuests } from "../access/helpers";
import { investigated, owner, proposed } from "../runs/helpers";

// tests/access/isolation.db.test.ts covers reading and direct writes for every table, approvals and tickets included.

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const left = async (workspaceId: string) =>
  (await pool().query(
    `select (select count(*)::int from public.approvals where workspace_id = $1) as approvals,
            (select count(*)::int from public.tickets where workspace_id = $1) as tickets,
            (select count(*)::int from public.runs where workspace_id = $1) as runs`, [workspaceId])).rows[0];

it("deleting the project of an incident leaves no approval or ticket behind", async () => {
  const [me, other] = [await owner(), await owner()];
  for (const member of [me, other]) {
    await investigated(member);
    await proposed(member, "sign-in");
    expect(await left(member.workspaceId)).toEqual({ approvals: 2, tickets: 1, runs: 2 });
  }
  await pool().query("delete from public.projects where workspace_id = $1", [me.workspaceId]);
  expect(await left(me.workspaceId)).toEqual({ approvals: 0, tickets: 0, runs: 0 });
  expect(await left(other.workspaceId)).toEqual({ approvals: 2, tickets: 1, runs: 2 });
});

it("a ticket or proposal cannot point into another workspace", async () => {
  const [me, other] = [await owner(), await owner()];
  const [mine, theirs] = [await proposed(me), await proposed(other)];
  const insert = (workspaceId: string, incidentId: string) => pool().query(
    `insert into public.tickets (workspace_id, incident_id, approval_id, number, title, body, position)
     select $1, $2, a.id, 1, 'x', 'x', 1 from public.approvals a where a.run_id = $3`, [workspaceId, incidentId, mine.id]);
  await expect(insert(me.workspaceId, theirs.incidentId)).rejects.toMatchObject({ code: "23503" });
  await expect(insert(other.workspaceId, theirs.incidentId)).rejects.toMatchObject({ code: "23503" });
  await expect(pool().query("update public.approvals set workspace_id = $1 where run_id = $2", [other.workspaceId, mine.id]))
    .rejects.toMatchObject({ code: "23503" });
});
