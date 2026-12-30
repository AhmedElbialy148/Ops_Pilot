import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { adminClient, pool } from "@/server/db/privileged";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { owner } from "../runs/helpers";
import { added, documentsOf } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

const TEXT = "## Notes\n\nOnly the server may read this file.";
let me: Guest;
let id: string;
let path: string;

beforeAll(async () => {
  me = await owner();
  id = (await added(me, "notes.md", TEXT)).id;
  path = `${me.workspaceId}/${id}`;
});
afterAll(async () => {
  await documentsOf(me).remove(id);
  await removeCreatedGuests();
});

/** The storage API with this token, as a browser would use it. Without one, only the public key is sent. */
const storageAs = (token?: string) =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false }, ...(token && { global: { headers: { authorization: `Bearer ${token}` } } }),
  }).storage;
const content = async () => (await adminClient().storage.from("documents").download(path)).data?.text();
const objects = async () => (await pool().query("select name, version, metadata from storage.objects where bucket_id = 'documents' and name like $1 order by 1", [`${me.workspaceId}/%`])).rows;

it.each(["the owner of the file", "nobody"])("the file store is closed to a browser that shows the token of %s", async (who) => {
  const storage = storageAs(who === "nobody" ? undefined : me.token);
  const files = storage.from("documents");
  const before = await objects();
  expect(before).toHaveLength(1);
  const type = { contentType: "text/markdown" };
  const refused = async (what: string, work: Promise<{ data: unknown; error: { message: string } | null }>, message: RegExp) => {
    const { data, error } = await work;
    expect(data, what).toBeNull();
    expect(error?.message, what).toMatch(message);
  };
  const policy = /row-level security/;
  const missing = /not found/i;
  await refused("upload", files.upload(`${me.workspaceId}/${randomUUID()}`, "mine", type), policy);
  await refused("upload over the file", files.upload(path, "mine", { ...type, upsert: true }), policy);
  await refused("replace", files.update(path, "mine", type), /not found|row-level security/i);
  await refused("move", files.move(path, `${me.workspaceId}/moved`), missing);
  await refused("copy", files.copy(path, `${me.workspaceId}/copy`), missing);
  await refused("download", files.download(path), missing);
  await refused("signed address", files.createSignedUrl(path, 60), missing);
  await refused("signed upload", files.createSignedUploadUrl(`${me.workspaceId}/signed`), policy);
  await refused("open the bucket", storage.updateBucket("documents", { public: true }), /not found|row-level security/i);
  // These answer with an empty list, as if there were nothing.
  expect((await files.list(me.workspaceId)).data).toEqual([]);
  expect((await files.remove([path])).data).toEqual([]);
  expect((await storage.listBuckets()).data).toEqual([]);
  expect((await fetch(files.getPublicUrl(path).data.publicUrl)).ok).toBe(false);

  expect(await objects()).toEqual(before);
  expect(await content()).toBe(TEXT);
});

it("the bucket is private and limited, and no policy opens it", async () => {
  const { rows } = await pool().query("select public, file_size_limit::int, allowed_mime_types from storage.buckets where id = 'documents'");
  expect(rows).toEqual([{ public: false, file_size_limit: 4 * 1024 * 1024, allowed_mime_types: ["application/pdf", "text/markdown"] }]);
  const { rows: policies } = await pool().query("select polname from pg_policy where polrelid in ('storage.objects'::regclass, 'storage.buckets'::regclass)");
  expect(policies).toEqual([]);
});

it("a member's token cannot read the internal columns of a document", async () => {
  for (const column of ["attempt", "failure", "source_name"]) {
    const reply = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/documents?select=${column}`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, authorization: `Bearer ${me.token}` },
    });
    expect(reply.status, column).toBe(403);
  }
});
