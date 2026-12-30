import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { findPassages } from "@/server/knowledge/search";
import { current, HOST, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { addDocument, find } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

const SECRET = "Quetzalcoatlus rotation procedure";
let a: Guest;
let b: Guest;
let theirs: string;

beforeAll(async () => {
  a = await newGuest();
  b = await newGuest();
  theirs = await addDocument(a.workspaceId, SECRET);
});
beforeEach(() => {
  current.browser = b.browser;
});
afterAll(removeCreatedGuests);

const documents = async () => {
  const { GET } = await import("@/app/api/documents/route");
  const reply = await GET();
  expect(reply.status).toBe(200);
  return (await reply.json()).items as { id: string; title: string; library: boolean }[];
};

const rest = (guest: Guest, path: string, method = "GET", body?: unknown) =>
  fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, authorization: `Bearer ${guest.token}`,
      "content-type": "application/json", host: HOST,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

it("never finds another workspace's document, by words or by meaning", async () => {
  // The same vector as the private passage: the nearest there is.
  const same = Array(3072).fill(1);
  expect((await find("quetzalcoatlus")).items).toEqual([]);
  expect(await findPassages(b.workspaceId, "quetzalcoatlus", same)).toEqual([]);

  current.browser = a.browser;
  expect((await find("quetzalcoatlus")).items).toMatchObject([{ documentId: theirs, text: SECRET, library: false }]);
  expect(await findPassages(a.workspaceId, "!!", same)).toMatchObject([{ documentId: theirs }]);
});

it("lists the library and one's own documents only", async () => {
  const seen = await documents();
  expect(seen.map(({ id }) => id)).not.toContain(theirs);
  expect(seen.length).toBeGreaterThanOrEqual(8);
  expect(seen.every(({ library }) => library)).toBe(true);

  current.browser = a.browser;
  const own = await documents();
  expect(own.filter(({ library }) => !library)).toEqual([
    { id: theirs, title: "Private notes", library: false, fileName: "notes.md", status: "ready", failure: null, createdAt: expect.any(String) },
  ]);
  expect(own).toHaveLength(seen.length + 1);
});

it("lets a member's own token read the library, and change nothing in it", async () => {
  const stored = async () =>
    (await pool().query(
      `select d.id, d.title, d.status, p.id as passage, p.body from public.documents d
       join public.passages p on p.document_id = d.id where d.workspace_id is null order by p.id`,
    )).rows;
  const before = await stored();
  const read = await rest(b, "documents?select=id,title&workspace_id=is.null");
  expect((await read.json()).length).toBeGreaterThanOrEqual(8);

  const { id, passage } = before[0];
  const attempts = [
    ["documents", "POST", { title: "x", source_name: "x.md", status: "ready" }],
    [`documents?id=eq.${id}`, "PATCH", { title: "x" }],
    [`documents?id=eq.${id}`, "DELETE"],
    ["passages", "POST", { document_id: id, position: 99, document_title: "x", locator: "x", body: "x", embedding_model: "x" }],
    [`passages?id=eq.${passage}`, "PATCH", { body: "x" }],
    [`passages?id=eq.${passage}`, "DELETE"],
  ] as const;
  for (const [path, method, body] of attempts) {
    const reply = await rest(b, path, method, body);
    expect(await reply.json(), `${method} ${path}`).toMatchObject({ code: "42501" });
    expect(reply.status).toBe(403);
  }
  expect(await stored()).toEqual(before);
});

it("shows the library to nobody without an active workspace", async () => {
  const guest = await newGuest();
  const count = async () => ((await (await rest(guest, "passages?select=id&workspace_id=is.null")).json()) as unknown[]).length;
  expect(await count()).toBeGreaterThan(8);
  await pool().query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [guest.workspaceId]);
  expect(await count()).toBe(0);
  const signedOut = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/passages?select=id`, {
    headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY! },
  });
  expect(signedOut.status).toBe(401);
});

it("cannot store a passage with a wider reach than its document", async () => {
  const insert = (workspaceId: string | null) =>
    pool().query(
      `insert into public.passages (document_id, workspace_id, position, document_title, locator, body, embedding, embedding_model)
       values ($1, $2, 2, 'x', 'x', 'x', array_fill(1, array[3072])::extensions.vector, 'x')`,
      [theirs, workspaceId],
    );
  // Into the library, and into another workspace.
  await expect(insert(null)).rejects.toMatchObject({ code: "23503" });
  await expect(insert(b.workspaceId)).rejects.toMatchObject({ code: "23503" });
  await expect(insert(a.workspaceId)).resolves.toBeTruthy();
});
