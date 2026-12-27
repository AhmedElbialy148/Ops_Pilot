import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { HOST, newGuest, removeCreatedGuests } from "../access/helpers";
import { seedIncidents } from "./seed";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

let incident: string;

beforeAll(async () => {
  const { workspaceId } = await newGuest();
  const incidents = await seedIncidents(pool(), workspaceId, 200, new Date().toISOString());
  incident = incidents.find(({ service }) => service === "checkout")!.id;
  // Spread over an hour and three services, so the page of one incident has far more logs to choose from than it shows.
  await pool().query(
    `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
     select $1, p.id, ($2::text[])[1 + n % 3], (array['info', 'warn', 'error'])[1 + n / 3 % 3],
            'Request ' || n || ' took longer than expected', now() - n * interval '72 milliseconds' + interval '30 minutes', now()
     from public.projects p, generate_series(1, 50000) n where p.workspace_id = $1`,
    [workspaceId, ["checkout", "search", "payment"]],
  );
  await pool().query("analyze public.incidents, public.incident_events, public.log_events");
}, 60_000);
afterAll(removeCreatedGuests, 60_000);

async function p95(request: () => Promise<Response>) {
  const times: number[] = [];
  for (let i = 0; i < 101; i++) {
    const start = performance.now();
    const reply = await request();
    await reply.text();
    expect(reply.status).toBe(200);
    times.push(performance.now() - start);
  }
  // Without the first, which also loads the code.
  return times.slice(1).sort((a, b) => a - b)[94]!;
}

it("answers the incident list and one incident quickly with 200 incidents and 50,000 logs", async () => {
  const { rows } = await pool().query(
    `select (select count(*) from public.incidents where workspace_id = i.workspace_id)::int as incidents,
            (select count(*) from public.log_events where workspace_id = i.workspace_id)::int as logs
     from public.incidents i where id = $1`,
    [incident],
  );
  expect(rows[0]).toEqual({ incidents: 200, logs: 50_000 });

  const list = await import("@/app/api/incidents/route");
  const listTime = await p95(() => list.GET(new Request(`https://${HOST}/api/incidents`)));
  const one = await import("@/app/api/incidents/[id]/route");
  const oneTime = await p95(() =>
    one.GET(new Request(`https://${HOST}/api/incidents/${incident}`), { params: Promise.resolve({ id: incident }) }));
  console.log(`incident list p95: ${listTime.toFixed(1)} ms; one incident p95: ${oneTime.toFixed(1)} ms`);
  expect(listTime).toBeLessThan(500);
  expect(oneTime).toBeLessThan(500);
});
