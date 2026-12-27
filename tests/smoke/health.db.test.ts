import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

const holder = globalThis as unknown as { opspilotPool?: Pool };

async function health(databaseUrl?: string) {
  await holder.opspilotPool?.end();
  delete holder.opspilotPool;
  if (databaseUrl) vi.stubEnv("DATABASE_URL", databaseUrl);
  const { GET } = await import("@/app/api/health/route");
  return GET();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/health", () => {
  it("is 200 when the database answers", async () => {
    expect((await health()).status).toBe(200);
  });

  it("is 503 within the limit when the database accepts connections but never answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sockets: Socket[] = [];
    const silent = createServer((socket) => {
      sockets.push(socket.on("error", () => {}));
      // Finish the login handshake (AuthenticationOk, ReadyForQuery), then ignore every query.
      socket.once("data", () => socket.write(Buffer.from("520000000800000000" + "5a0000000549", "hex")));
    });
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const { port } = silent.address() as AddressInfo;
    const start = performance.now();
    const reply = await health(`postgresql://u:p@127.0.0.1:${port}/x`);
    expect(reply.status).toBe(503);
    expect(performance.now() - start).toBeGreaterThan(1_500);
    expect(performance.now() - start).toBeLessThan(5_000);
    sockets.forEach((s) => s.destroy());
    silent.close();
  });

  it("is 503 without connection details when the database is down", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Port 1 refuses connections, as a stopped database does.
    const reply = await health("postgresql://admin:s3cret@127.0.0.1:1/postgres");
    const body = await reply.text();
    expect(reply.status).toBe(503);
    expect(JSON.parse(body)).toMatchObject({ code: "provider_unavailable" });
    expect(body).not.toMatch(/s3cret|127\.0\.0\.1|ECONNREFUSED/);
    expect(log.mock.calls.flat().join()).toContain("ECONNREFUSED");
    expect(log.mock.calls.flat().join()).not.toContain("s3cret");
  });
});
