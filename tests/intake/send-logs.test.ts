import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createLogSender, sendChange } from "../../examples/send-logs/opspilot.mjs";
import { senderSchemas } from "@/server/intake/schema";

type Batch = { batchId: string; logs: { level: string; message: string; service: string; attributes?: object }[] };
type Reply = { status: number; headers?: Record<string, string> } | "hang";

const open: Server[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const server of open.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** Stands in for OpsPilot and answers as told. */
async function opspilot(answer: (count: number) => Reply = () => ({ status: 202 }), port = 0) {
  const received: { path: string; headers: IncomingHttpHeaders; body: Batch; at: number }[] = [];
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()), at: Date.now() });
    const next = answer(received.length);
    if (next !== "hang") reply.writeHead(next.status, next.headers).end(JSON.stringify({ detail: "Because." }));
  });
  open.push(server);
  await once(server.listen(port, "127.0.0.1"), "listening");
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, messages: () => received.flatMap(({ body }) => body.logs.map(({ message }) => message)) };
}

/** An address where nobody answers. */
async function nowhere() {
  const { url } = await opspilot();
  const server = open.pop()!;
  await new Promise((done) => server.close(done));
  return url;
}

const sender = (url: string, options = {}) => {
  const problems: string[] = [];
  return { problems, logs: createLogSender({ service: "web", url, key: "test-key", onProblem: (problem) => problems.push(problem), ...options }) };
};
const range = (count: number) => Array.from({ length: count }, (_, n) => n);

it("sends logs in batches that OpsPilot accepts, by count and by time", async () => {
  const server = await opspilot();
  const { logs, problems } = sender(server.url, { batchSize: 50, intervalMs: 5_000 });
  for (const n of range(50)) logs.info(`log ${n}`, { n });
  await vi.waitFor(() => expect(server.messages()).toHaveLength(50), { timeout: 4_000 });
  logs.error(new Error("Broken"));
  await vi.waitFor(() => expect(server.messages()).toHaveLength(51), { timeout: 12_000 });
  expect(server.received).toHaveLength(2);
  expect(server.received[0]).toMatchObject({ path: "/api/ingest/v1/logs", headers: { authorization: "Bearer test-key", "content-type": "application/json" } });
  expect(server.received[1]!.body.logs[0]).toMatchObject({ level: "error", service: "web", message: expect.stringMatching(/^Error: Broken\n\s+at /) });
  for (const { body } of server.received) expect(senderSchemas.logs.safeParse(body).success).toBe(true);
  // The server has the logs a moment before the sender has the reply.
  await vi.waitFor(() => expect(logs.stats).toEqual({ unsent: 0, dropped: 0 }), { timeout: 5_000 });
  expect(problems).toEqual([]);
}, 30_000);

it("makes one valid batch out of anything that an app may log", async () => {
  const server = await opspilot();
  const { logs } = sender(server.url);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  let deep: object = {};
  for (let n = 0; n < 30; n++) deep = { deep };
  const odd = [undefined, null, "", 12, Symbol("x"), { a: 1 }, "x".repeat(20_000), "\u{1F600}".repeat(4_001), "\0"];
  for (const message of odd) logs.warn(message);
  for (const attributes of [circular, deep, { big: "x".repeat(5_000) }, { count: BigInt(1) }, [1], "text", null, { toJSON: () => null }, { at: new Date(0), fine: true }]) {
    logs.info("attributes", attributes as object);
  }
  logs.info({ toString() { throw new Error("no text"); } });
  expect(await logs.flush()).toBe(true);
  expect(server.received).toHaveLength(1);
  const { body } = server.received[0]!;
  expect(senderSchemas.logs.safeParse(body)).toMatchObject({ success: true });
  expect(body.logs).toHaveLength(odd.length + 9);
  expect(body.logs.at(-1)!.attributes).toEqual({ at: "1970-01-01T00:00:00.000Z", fine: true });
  expect(logs.stats).toEqual({ unsent: 0, dropped: 1 });
});

it("keeps each request below 1 MB and 500 logs", async () => {
  const server = await opspilot();
  const { logs } = sender(server.url);
  for (const n of range(200)) logs.info(`${n} ${"\u6F22".repeat(7_900)}`);
  for (const n of range(700)) logs.info(`small ${n}`);
  expect(await logs.flush()).toBe(true);
  expect(server.messages()).toHaveLength(900);
  for (const { body, headers } of server.received) {
    expect(Number(headers["content-length"])).toBeLessThanOrEqual(1024 * 1024);
    expect(body.logs.length).toBeLessThanOrEqual(500);
  }
});

it("sends the same batch again under the same ID, after the pause that OpsPilot asks for", async () => {
  const server = await opspilot((count) => (count === 1 ? { status: 503 } : count === 2 ? { status: 429, headers: { "retry-after": "2" } } : { status: 202 }));
  const { logs, problems } = sender(server.url, { intervalMs: 10 });
  logs.info("first");
  await vi.waitFor(() => expect(server.received).toHaveLength(1));
  logs.info("second");
  await vi.waitFor(() => expect(server.messages()).toEqual(["first", "first", "first", "second"]), { timeout: 8_000 });
  const [a, b, c, d] = server.received;
  expect([b!.body.batchId, c!.body.batchId]).toEqual([a!.body.batchId, a!.body.batchId]);
  expect(d!.body.batchId).not.toBe(a!.body.batchId);
  expect(c!.at - b!.at).toBeGreaterThanOrEqual(1_990);
  expect(problems).toEqual([expect.stringContaining("503"), expect.stringContaining("429 Because.")]);
  // The server has the logs a moment before the sender has the reply.
  await vi.waitFor(() => expect(logs.stats).toEqual({ unsent: 0, dropped: 0 }), { timeout: 5_000 });
}, 15_000);

it("drops a batch that OpsPilot does not want, and goes on with the next one", async () => {
  const server = await opspilot((count) => ({ status: count === 1 ? 422 : 202 }));
  const { logs, problems } = sender(server.url);
  logs.info("bad");
  expect(await logs.flush()).toBe(true);
  logs.info("good");
  expect(await logs.flush()).toBe(true);
  expect(server.messages()).toEqual(["bad", "good"]);
  expect(logs.stats).toEqual({ unsent: 0, dropped: 1 });
  expect(problems).toEqual([expect.stringContaining("422 Because.")]);
});

it("does not go over 60 requests a minute, however much the app logs", async () => {
  const server = await opspilot();
  const { logs } = sender(server.url, { intervalMs: 10 });
  const end = Date.now() + 3_000;
  while (Date.now() < end) {
    for (const n of range(20)) logs.info(`log ${n}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(server.received.length).toBeLessThanOrEqual(3);
  expect(logs.stats.dropped).toBe(0);
}, 10_000);

it("with OpsPilot unreachable, keeps the newest 1,000 logs, counts the others and never throws", async () => {
  const { logs, problems } = sender(await nowhere(), { intervalMs: 1 });
  const start = performance.now();
  for (const n of range(500)) logs.error(`early ${n}`);
  expect(await logs.flush()).toBe(false);
  for (const n of range(5_000)) logs.error(`log ${n}`, { n });
  expect(performance.now() - start).toBeLessThan(1_000);
  expect(logs.stats).toEqual({ unsent: 1_000, dropped: 4_500 });
  expect(await logs.close(500)).toBe(false);
  expect(logs.stats).toEqual({ unsent: 1_000, dropped: 4_500 });
  expect(problems).toEqual([expect.stringContaining("cannot be reached")]);
});

it("sends exactly the newest 1,000 once OpsPilot is back", async () => {
  const url = await nowhere();
  const { logs } = sender(url, { intervalMs: 60_000 });
  for (const n of range(300)) logs.error(`early ${n}`);
  await logs.flush();
  for (const n of range(1_100)) logs.error(`log ${n}`);
  const server = await opspilot(undefined, Number(new URL(url).port));
  expect(await logs.close()).toBe(true);
  expect(server.messages()).toEqual(range(1_000).map((n) => `log ${n + 100}`));
  expect(logs.stats).toEqual({ unsent: 0, dropped: 400 });
});

it("stops waiting for a silent OpsPilot when the time for the end is over", async () => {
  const { logs } = sender((await opspilot(() => "hang")).url);
  logs.error("last words");
  const start = performance.now();
  expect(await logs.close(300)).toBe(false);
  expect(performance.now() - start).toBeLessThan(900);
  expect(logs.stats.unsent).toBe(1);
});

it("sends nothing, and says so once, without a key or over an unsafe address", async () => {
  const server = await opspilot();
  for (const [url, key] of [[server.url, ""], ["", "test-key"], ["http://opspilot.example", "test-key"], ["nonsense", "test-key"]]) {
    const { logs, problems } = sender(url!, { key });
    logs.error("lost");
    expect(await logs.flush()).toBe(true);
    expect(problems).toEqual([expect.stringContaining("OPSPILOT_KEY")]);
  }
  expect(server.received).toEqual([]);
});

it("sends a change record, tries again under the same ID, and gives up without failing", async () => {
  const change = { service: "web", kind: "deploy" as const, reference: "1.4.2", summary: "Lower the pool size", link: "https://git.example/1", key: "test-key" };
  const server = await opspilot((count) => ({ status: count === 1 ? 500 : 202 }));
  expect(await sendChange({ ...change, url: server.url })).toBe(true);
  expect(server.received.map(({ path }) => path)).toEqual(["/api/ingest/v1/changes", "/api/ingest/v1/changes"]);
  expect(server.received[1]!.body).toEqual(server.received[0]!.body);
  expect(senderSchemas.changes.safeParse(server.received[0]!.body).success).toBe(true);

  const problems: string[] = [];
  expect(await sendChange({ ...change, url: await nowhere(), onProblem: (problem) => problems.push(problem) })).toBe(false);
  expect(problems).toEqual([expect.stringContaining("cannot be reached")]);
}, 15_000);

it("the example app keeps serving while OpsPilot is unreachable, and tells how many logs it lost", async () => {
  const child = spawn(process.execPath, ["examples/send-logs/app.mjs"], {
    env: { ...process.env, PORT: "0", OPSPILOT_URL: await nowhere(), OPSPILOT_KEY: "test-key" }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let printed = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (printed += data));
  const address = await vi.waitFor(() => /http:\/\/localhost:\d+/.exec(printed)![0], { timeout: 10_000 });

  const times: number[] = [];
  for (const n of range(60)) {
    const replies = await Promise.all(range(20).map(async (m) => {
      const start = performance.now();
      const { status } = await fetch(`${address}/${(n + m) % 2 ? "fail" : ""}`);
      times.push(performance.now() - start);
      return status;
    }));
    expect(replies.filter((status) => status === 500)).toHaveLength(10);
    expect(replies.filter((status) => status === 200)).toHaveLength(10);
  }
  expect(times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)]).toBeLessThan(500);
  expect(await (await fetch(`${address}/stats`)).json()).toEqual({ unsent: 1_000, dropped: 200 });
  expect(printed.match(/\[opspilot\]/g)).toHaveLength(1);
  expect(child.exitCode).toBeNull();
}, 60_000);
