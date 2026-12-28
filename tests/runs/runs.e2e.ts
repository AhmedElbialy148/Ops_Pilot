import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({
  // A visitor address per test, so that the hourly guest limit does not add up.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
});

// Everything here goes through a real server: the work after the reply, the open stream, and its end.
test("a guest's investigation runs to its end while the browser listens", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const origin = new URL(baseURL!).origin;
  const post = (path: string, data?: object) => page.request.post(path, { headers: { origin }, data });
  await page.goto("/");
  expect((await post("/api/session/guest")).status()).toBe(201);
  const { incident } = await (await post("/api/demo-shop/scenarios/payment-service")).json();
  const reply = await post(`/api/incidents/${incident.id}/runs`);
  expect(reply.status()).toBe(202);
  const run = await reply.json();
  expect(run).toMatchObject({ status: "queued", runsLeft: 2 });

  // Until the run ends or pauses.
  const listen = () => page.evaluate((id) => new Promise<{ id: string; type: string; data: string }[]>((resolve, reject) => {
    const events: { id: string; type: string; data: string }[] = [];
    let pause: ReturnType<typeof setTimeout>;
    const source = new EventSource(`/api/runs/${id}/events`);
    for (const type of ["step_started", "step_finished", "finding", "run_status"]) {
      source.addEventListener(type, ({ lastEventId, data }) => {
        events.push({ id: lastEventId, type, data });
        if (type !== "run_status") return;
        const { status } = JSON.parse(data);
        // The pause is over when something follows it, which the server sends at once.
        clearTimeout(pause);
        if (status === "running") return;
        if (status === "waiting_approval") return void (pause = setTimeout(() => (source.close(), resolve(events)), 1_500));
        source.close();
        resolve(events);
      });
    }
    setTimeout(() => reject(new Error(JSON.stringify(events))), 60_000);
  }), run.id);
  const first = await listen();
  expect(JSON.parse(first.at(-1)!.data)).toEqual({ status: "waiting_approval" });
  const { proposal } = await (await page.request.get(`/api/runs/${run.id}`)).json();
  expect((await post(`/api/approvals/${proposal.id}/decision`, { decision: "approve", payloadHash: proposal.payloadHash })).status()).toBe(200);
  // From the first event again, as a page that is opened later.
  const seen = await listen();
  expect(seen.slice(0, first.length)).toEqual(first);
  expect(JSON.parse(seen.at(-1)!.data)).toEqual({ status: "completed" });
  expect(seen.map((event) => Number(event.id))).toEqual(seen.map((event) => Number(event.id)).toSorted((a, b) => a - b));
  expect(new Set(seen.map((event) => event.id)).size).toBe(seen.length);

  const result = await (await page.request.get(`/api/runs/${run.id}`)).json();
  expect(result).toMatchObject({ status: "completed", findings: [{ component: "payment-service", causeCategory: "wrong_configuration" }] });
  expect((await page.request.get(`/api/runs/${run.id}/events`, { headers: { "last-event-id": seen.at(-1)!.id } })).status()).toBe(204);
  expect((await post(`/api/runs/${run.id}/cancel`)).status()).toBe(409);
});
