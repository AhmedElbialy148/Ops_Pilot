import { expect, it } from "vitest";
import { GET } from "@/app/api/health/route";

it("answers the health check quickly", async () => {
  await GET();
  const times: number[] = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    expect((await GET()).status).toBe(200);
    times.push(performance.now() - start);
  }
  const p95 = times.sort((a, b) => a - b)[94]!;
  console.log(`health p95: ${p95.toFixed(1)} ms`);
  expect(p95).toBeLessThan(100);
});
