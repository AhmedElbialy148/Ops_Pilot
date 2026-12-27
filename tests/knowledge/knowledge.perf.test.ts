import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { find, search } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

const PASSAGES = 5_000;
let guest: Guest;

beforeAll(async () => {
  guest = await newGuest();
  const { rows } = await pool().query(
    `insert into public.documents (workspace_id, title, source_name, status)
     values ($1, 'Synthetic', 'synthetic.md', 'ready') returning id`,
    [guest.workspaceId],
  );
  // In parts, because one statement may take 10 seconds at most.
  for (let start = 1; start <= PASSAGES; start += 500) {
    await pool().query(
      `insert into public.passages (document_id, workspace_id, position, document_title, locator, body, embedding, embedding_model)
       select $1, $2, n, 'Synthetic', 'Section ' || n,
              'Request ' || n || ' waited for a connection. ' || repeat('The pool was busy and the size stayed the same. ', 12),
              (select array_agg(random() - 0.5) from generate_series(1, 3072) where n > 0)::extensions.vector, 'gemini-embedding-001'
       from generate_series($3::int, $3::int + 499) n`,
      [rows[0].id, guest.workspaceId, start],
    );
  }
  await pool().query("analyze public.documents, public.passages");
}, 60_000);
afterAll(async () => {
  await removeCreatedGuests();
  await pool().query("vacuum analyze public.passages");
}, 60_000);

it("searches 5,000 passages by words and meaning within 300 ms", async () => {
  const { rows } = await pool().query("select count(*)::int as n from public.passages where workspace_id = $1", [guest.workspaceId]);
  expect(rows[0].n).toBe(PASSAGES);

  const queries = ["pool-size", "DB_POOL_MAX", "Nobody can log in because the server time is off"];
  const times: number[] = [];
  for (let i = 0; i < 101; i++) {
    // The guest limit would switch meaning off after 30 searches.
    await pool().query("update public.workspaces set embedded_searches_used = 0 where id = $1", [guest.workspaceId]);
    const start = performance.now();
    const reply = await search({ q: queries[i % queries.length]! });
    const { degraded, items } = await reply.json();
    times.push(performance.now() - start);
    expect(degraded).toBe(false);
    expect(items.length).toBeGreaterThan(0);
  }
  // Without the first, which also loads the code.
  const sorted = times.slice(1).sort((a, b) => a - b);
  console.log(`knowledge search with ${PASSAGES} passages: median ${sorted[49]!.toFixed(1)} ms, p95 ${sorted[94]!.toFixed(1)} ms`);
  expect(sorted[94]).toBeLessThan(300);
});

it("says that nothing matches, also among 5,000 passages", async () => {
  expect(await find("chocolate cake recipe")).toEqual({ items: [], degraded: false });
});
