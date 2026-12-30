import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { pool } from "@/server/db/privileged";
import { findPassages } from "@/server/knowledge/search";
import { readEmbeddings, readLibrary, storeLibrary } from "../../scripts/seed-library.mjs";
import { Browser, current, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { addDocument, embeddingReply, fakeGoogle, find, meaningSearchesUsed, search } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

let guest: Guest;
beforeAll(async () => {
  guest = await newGuest();
});
beforeEach(() => {
  current.browser = guest.browser;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(removeCreatedGuests);

const CONNECTIONS = "Requests that wait for a database connection";
const places = (items: { title: string; location: string }[]) => items.map(({ title, location }) => `${title} / ${location}`);

describe("the expected passage is among the first five", () => {
  it.each([
    ["DB_POOL_MAX", CONNECTIONS, "Choose a pool-size"],
    ["pool-size", CONNECTIONS, "Choose a pool-size"],
    ["ENOTFOUND", "Host names that do not resolve", "What the error codes mean"],
    ["OOMKilled", "Containers that keep restarting", "Read the reason"],
    ["idle_in_transaction_session_timeout", "Past incident: monthly reports kept connections open", "What we changed"],
  ])("for the identifier %s, by words alone too", async (q, title, location) => {
    const { items, degraded } = await find(q);
    expect(degraded).toBe(false);
    expect(places(items.slice(0, 5))).toContain(`${title} / ${location}`);
    expect(places(await findPassages(guest.workspaceId, q, null)).slice(0, 5)).toContain(`${title} / ${location}`);
  });

  it.each([
    ["customers were charged more than once", "An outside provider is slow or refuses requests", "Repeat payments safely"],
    ["uploads hang and pictures take forever to appear", "File storage that is slow or full", "Summary"],
    ["the program eats more and more RAM until it dies", "Containers that keep restarting", "Too much memory"],
    ["nobody can log in because the server time is off", "Past incident: staff could not sign in because a clock was wrong", "What we found"],
    ["how do I return to the version from yesterday", "Undo a release or a setting", "Go back"],
  ])("for the description: %s", async (q, title, location) => {
    const { items, degraded } = await find(q);
    expect(degraded).toBe(false);
    expect(items.length).toBeLessThanOrEqual(10);
    expect(places(items.slice(0, 5))).toContain(`${title} / ${location}`);
  });

  it("and meaning adds what words miss", async () => {
    const q = "the program eats more and more RAM until it dies";
    expect(places(await findPassages(guest.workspaceId, q, null)).slice(0, 5))
      .not.toContain("Containers that keep restarting / Too much memory");
  });
});

describe("the reply", () => {
  it("holds only the documented fields", async () => {
    const { items } = await find("DB_POOL_MAX");
    expect(items[0]).toEqual({
      id: expect.any(String), documentId: expect.any(String), title: CONNECTIONS, location: "Choose a pool-size",
      text: expect.stringContaining("`DB_POOL_MAX` limits"), library: true,
    });
  });

  it.each(["chocolate cake recipe", "best hiking trails in Norway"])("is empty for an unrelated search: %s", async (q) => {
    expect(await find(q)).toEqual({ items: [], degraded: false });
  });

  it.each(["' or 1=1 --", "a:*&|!(", "\\", "<->", "%_", "!!", "the of", "😀", "\ud800", "x".repeat(200), "a | b & !c"])(
    "accepts any text: %j", async (q) => {
      expect((await search({ q })).status).toBe(200);
    });

  it("refuses bad input, counts nothing and searches nothing", async () => {
    const before = await meaningSearchesUsed(guest.workspaceId);
    for (const query of ["", "q=", "q=%20%20", `q=${"x".repeat(201)}`, "q=a%00b", "q=a&q=b", "q=a&workspaceId=other"]) {
      const reply = await search(query);
      expect(reply.status, query).toBe(422);
      expect(await reply.json()).toMatchObject({ code: "validation" });
    }
    expect(await meaningSearchesUsed(guest.workspaceId)).toBe(before);
  });

  it("needs a session", async () => {
    current.browser = new Browser();
    expect((await search({ q: "pool-size" })).status).toBe(401);
    const { GET } = await import("@/app/api/documents/route");
    expect((await GET()).status).toBe(401);
  });

  it("leaves out a document that is not ready, for words and for meaning", async () => {
    const id = await addDocument(guest.workspaceId, "Zanzibarite procedure", "processing");
    expect((await find("zanzibarite")).items).toEqual([]);
    const same = Array(3072).fill(1);
    expect(await findPassages(guest.workspaceId, "zanzibarite", same)).toEqual([]);
    await pool().query("update public.documents set status = 'ready' where id = $1", [id]);
    expect((await find("zanzibarite")).items).toHaveLength(1);
    expect(await findPassages(guest.workspaceId, "!!", same)).toHaveLength(1);
    // Vectors of another model are not compared.
    await pool().query("update public.passages set embedding_model = 'other' where document_id = $1", [id]);
    expect(await findPassages(guest.workspaceId, "!!", same)).toEqual([]);
  });
});

describe("when meaning is not available", () => {
  it("uses Google's vector while it works", async () => {
    const requests = fakeGoogle(() => embeddingReply());
    expect((await find("ENOTFOUND")).degraded).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("does not send Google a secret that was typed", async () => {
    const requests = fakeGoogle(() => embeddingReply());
    await find("login password=hunter2 failed");
    expect(JSON.parse(String(requests[0]!.init!.body)).content.parts[0].text).toBe("login password=[masked] failed");
  });

  it.each([
    ["fails", () => new Response("", { status: 500 }), 2],
    ["refuses", () => new Response("", { status: 429 }), 1],
  ])("returns keyword results marked degraded if Google %s", async (_, answer, calls) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = fakeGoogle(answer);
    const { items, degraded } = await find("ENOTFOUND");
    expect(degraded).toBe(true);
    expect(places(items)[0]).toBe("Host names that do not resolve / What the error codes mean");
    expect(requests).toHaveLength(calls);
    // Neither the key nor what the person typed.
    expect(warn.mock.calls.flat().join()).toMatch(/embedding_failed/);
    expect(warn.mock.calls.flat().join()).not.toMatch(/test-key|ENOTFOUND/);
  });

  it("does the same without a key, and does not count the search", async () => {
    const requests = fakeGoogle(() => embeddingReply());
    vi.stubEnv("GOOGLE_API_KEY", "");
    const before = await meaningSearchesUsed(guest.workspaceId);
    const { items, degraded } = await find("ENOTFOUND");
    expect(degraded).toBe(true);
    expect(items.length).toBeGreaterThan(0);
    expect(requests).toEqual([]);
    expect(await meaningSearchesUsed(guest.workspaceId)).toBe(before);
  });
});

describe("loading the library", () => {
  /** Undone at the end, because every test shares the library. */
  async function undone(work: (db: PoolClient) => Promise<void>) {
    const db = await pool().connect();
    try {
      await db.query("begin");
      await work(db);
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
  const contents = async (db: PoolClient) =>
    (await db.query(
      `select d.id as document, d.source_name, p.id, p.position, p.locator, p.body from public.documents d
       join public.passages p on p.document_id = d.id where d.workspace_id is null order by d.source_name, p.position`,
    )).rows;
  const wanted = readLibrary();

  it("twice changes nothing, and stores every passage in order", () =>
    undone(async (db) => {
      await storeLibrary(db);
      const first = await contents(db);
      expect(await storeLibrary(db)).toEqual({ documents: wanted.length, changed: 0 });
      expect(await contents(db)).toEqual(first);
      expect(first.map(({ source_name, locator, body }) => ({ source_name, locator, body }))).toEqual(
        wanted.flatMap((d) => d.passages.map(({ locator, body }) => ({ source_name: d.sourceName, locator, body }))),
      );
      // Also when started from nothing.
      await db.query("delete from public.documents where workspace_id is null");
      await storeLibrary(db);
      expect(await contents(db)).toHaveLength(first.length);
    }));

  it("removes what left the content folder, replaces what changed, and leaves workspace documents alone", async () => {
    const own = await addDocument(guest.workspaceId, "Mine");
    await undone(async (db) => {
      await storeLibrary(db);
      const [removed, shortened, ...rest] = wanted;
      const less = { ...shortened!, passages: shortened!.passages.slice(1) };
      expect(await storeLibrary(db, [less, ...rest])).toEqual({ documents: wanted.length - 1, changed: 1 });
      const now = await contents(db);
      expect(now.some(({ source_name }) => source_name === removed!.sourceName)).toBe(false);
      expect(now.filter(({ source_name }) => source_name === less.sourceName)).toHaveLength(less.passages.length);
      expect((await db.query("select 1 from public.documents where id = $1", [own])).rowCount).toBe(1);
    });
  });

  it("refuses text whose embedding was not recorded", () =>
    undone(async (db) => {
      const [first, ...rest] = wanted;
      const edited = { ...first!, passages: [{ ...first!.passages[0]!, hash: "changed" }] };
      await expect(storeLibrary(db, [edited, ...rest], readEmbeddings())).rejects.toThrow(/was changed. Record/);
    }));
});
