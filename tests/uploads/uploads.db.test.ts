import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { MAX_DOCUMENTS, MAX_FILE_BYTES } from "@/server/knowledge/vocabulary";
import { HOST, removeCreatedGuests, type Guest } from "../access/helpers";
import { fakeGoogle } from "../knowledge/helpers";
import { failure, guest, owner, visitorOf } from "../runs/helpers";
import { lockedPdf, picturePdf, textPdf } from "./files";
import { added, batchReply, documentsOf, storedFor } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

let me: Guest;
beforeAll(async () => {
  me = await owner();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  for (const { id } of await documentsOf(me).own()) await documentsOf(me).remove(id);
  await removeCreatedGuests();
});

const MARKDOWN = "# Zebra runbook\n\nIntro.\n\n## Restart the zebrafish\n\nRun `zebractl restart`.\n\n### After it\n\nWatch the aquarium.";
const answer = async (reply: Response) => ({ status: reply.status, body: await reply.json() });
/** Lets the document look as if nothing had happened for this long. */
const rest = (id: string, time: string) =>
  pool().query("update public.documents set progress_at = clock_timestamp() - $2::interval where id = $1", [id, time]);

describe("an upload", () => {
  it("of Markdown is searchable by its headings", async () => {
    const documents = documentsOf(me);
    const reply = await documents.upload("zebra.md", MARKDOWN);
    const { status, body } = await answer(reply);
    expect({ status, body }).toEqual({
      status: 202, body: {
        id: expect.any(String), title: "zebra", library: false, fileName: "zebra.md", status: "processing", failure: null, createdAt: expect.any(String),
      },
    });
    expect(await documents.search("zebractl")).toEqual([]);
    await documents.scheduled().at(-1)!();
    expect(await documents.search("zebractl")).toMatchObject([
      { documentId: body.id, title: "Zebra runbook", location: "Restart the zebrafish", text: "Run `zebractl restart`.", library: false },
    ]);
    expect((await documents.search("aquarium"))[0]).toMatchObject({ location: "Restart the zebrafish › After it" });
    expect((await documents.own()).find(({ id }) => id === body.id)).toMatchObject({ title: "Zebra runbook", fileName: "zebra.md", status: "ready", failure: null });
  });

  it("of a PDF is searchable by its pages", async () => {
    const { id, title, status } = await added(me, "Giraffe guide.pdf", textPdf(["Feed the giraffe"], ["Measure the giraffeneck"]));
    expect({ title, status }).toEqual({ title: "Giraffe guide", status: "ready" });
    expect(await documentsOf(me).search("giraffeneck")).toMatchObject([{ documentId: id, title: "Giraffe guide", location: "Page 2" }]);
  });

  it("is found by meaning too, with Google's numbers", async () => {
    vi.stubEnv("AI_MODE", "live");
    const requests = fakeGoogle((_, init) => (String(init?.body).includes("requests") ? batchReply(init) : Response.json({ embedding: { values: Array(3072).fill(0.01) } })));
    const { id } = await added(me, "ostrich.md", "## Big birds\n\nThe ostrich cannot fly.");
    expect(JSON.parse(String(requests[0]!.init!.body)).requests[0].content.parts[0].text).toBe("ostrich\nBig birds\n\nThe ostrich cannot fly.");
    expect(await documentsOf(me).search("xylophone")).toMatchObject([{ documentId: id, location: "Big birds" }]);
  });

  it("keeps odd names and text as plain text, away from the path of the file", async () => {
    const name = "../../<img src=x onerror=alert(1)>.md";
    const { id, fileName, title, status } = await added(me, name, "## <script>alert(1)</script>\n\nplatypus <b>bold</b>");
    expect({ fileName, status }).toEqual({ fileName: name, status: "ready" });
    expect(title).toBe("<img src=x onerror=alert(1)>");
    expect((await documentsOf(me).search("platypus"))[0]).toMatchObject({ location: "<script>alert(1)</script>", text: "platypus <b>bold</b>" });
    expect((await storedFor(me.workspaceId)).files).toContain(id);
    expect(await added(me, "/", "## Odd\n\nwombat")).toMatchObject({ title: "/", status: "ready" });
  });
});

describe("a refused upload", () => {
  it("of a guest gets 403 and stores nothing", async () => {
    const visitor = await guest();
    let read = false;
    const body = new ReadableStream({ pull: (controller) => { read = true; controller.enqueue(Buffer.from("# Hi")); controller.close(); } }, { highWaterMark: 0 });
    for (const file of [MARKDOWN, body]) {
      expect(await answer(await documentsOf(visitor).upload("a.md", file))).toMatchObject({ status: 403, body: { code: "forbidden", detail: "Only the owner can do this." } });
    }
    expect(read).toBe(false);
    expect(documentsOf(visitor).scheduled()).toEqual([]);
    expect(await storedFor(visitor.workspaceId)).toEqual({ documents: [], passages: [], files: [] });
    const { id } = await added(me, "kiwi.md", "## Kiwi\n\nkiwi");
    for (const act of ["retry", "remove"] as const) expect((await documentsOf(visitor)[act](id)).status).toBe(403);
    expect((await documentsOf(me).own()).find((one) => one.id === id)?.status).toBe("ready");
  });

  it("says why, and stores nothing", async () => {
    const strict = await owner();
    const documents = documentsOf(strict);
    const kinds = "Only PDF files and Markdown files with UTF-8 text are supported.";
    const program = Buffer.concat([Buffer.from("MZ\x90\0\x03\0\0\0", "latin1"), Buffer.alloc(500)]);
    const expectRefused = async (reply: Response, status: number, code: string, detail: string) =>
      expect(await answer(reply)).toMatchObject({ status, body: { code, detail } });
    await expectRefused(await documents.upload("runbook.md", program, { "content-type": "text/markdown" }), 422, "validation", kinds);
    await expectRefused(await documents.upload("runbook.pdf", program, { "content-type": "application/pdf" }), 422, "validation", kinds);
    await expectRefused(await documents.upload("empty.md", ""), 422, "validation", "This file is empty.");
    const large = Buffer.alloc(Math.ceil(4.1 * 1024 * 1024), "a");
    await expectRefused(await documents.upload("large.md", large), 413, "too_large", "This file is larger than 4 MB.");
    // What the browser says about the length does not count.
    await expectRefused(await documents.upload("large.md", large, { "content-length": "10" }), 413, "too_large", "This file is larger than 4 MB.");
    for (const name of ["", " ", "x".repeat(201), "a\0b.md"]) expect((await documents.upload(name, MARKDOWN)).status).toBe(422);
    expect((await documents.upload("a.md", MARKDOWN, { origin: "https://evil.test" })).status).toBe(403);
    expect(documents.scheduled()).toEqual([]);
    expect(await storedFor(strict.workspaceId)).toEqual({ documents: [], passages: [], files: [] });
  });

  it("stops reading at the limit, and accepts exactly the limit", async () => {
    let sent = 0;
    const long = new ReadableStream({ pull: (controller) => {
      if (sent > 3 * MAX_FILE_BYTES) return controller.close();
      sent += 65_536;
      controller.enqueue(Buffer.alloc(65_536, "a"));
    } });
    expect((await documentsOf(me).upload("long.md", long)).status).toBe(413);
    expect(sent).toBeLessThan(MAX_FILE_BYTES + 10 * 65_536);
    const { status, failure: reason } = await added(me, "full.md", Buffer.alloc(MAX_FILE_BYTES, "a"));
    expect({ status, code: reason?.code }).toEqual({ status: "failed", code: "too_long" });
  });

  it("because the workspace is full counts uploads at the same time", async () => {
    const full = await owner();
    await pool().query(
      `insert into public.documents (workspace_id, title, source_name, status)
       select $1, 'x', 'x.md', 'failed' from generate_series(1, $2::int)`, [full.workspaceId, MAX_DOCUMENTS - 1]);
    // Held until all three wait, so that none of them can see what another one has added.
    const holder = await pool().connect();
    let uploads: Promise<Response>[] = [];
    try {
      await holder.query("begin");
      await holder.query("select 1 from public.workspaces where id = $1 for update", [full.workspaceId]);
      const { rows: [{ pid }] } = await holder.query("select pg_backend_pid() as pid");
      uploads = [1, 2, 3].map((n) => documentsOf(full).upload(`${n}.md`, MARKDOWN));
      await vi.waitFor(async () => {
        const { rows: [{ waiting }] } = await pool().query(
          `with recursive held(pid) as (
             select $1::int union
             select a.pid from pg_stat_activity a join held h on h.pid = any(pg_blocking_pids(a.pid)))
           select count(*)::int - 1 as waiting from held`, [pid]);
        expect(waiting).toBe(3);
      }, { timeout: 20_000 });
    } finally {
      await holder.query("commit");
      holder.release();
    }
    const replies = await Promise.all(uploads);
    expect(replies.map(({ status }) => status).sort()).toEqual([202, 429, 429]);
    const { documents, files } = await storedFor(full.workspaceId);
    expect([documents.length, files.length]).toEqual([MAX_DOCUMENTS, 1]);
    await documentsOf(full).remove(files[0]!);
  });
});

describe("a file that cannot be used", () => {
  it.each([
    ["only pictures", picturePdf(), "no_text", "No readable text was found."],
    ["a password", lockedPdf(), "password", "protected with a password"],
    ["damage", Buffer.from("%PDF-1.7 broken"), "damaged", "could not be read"],
    ["no text", Buffer.from("# Title only"), "no_text", "No readable text was found."],
  ])("because of %s fails with that reason and is never found", async (_, file, code, text) => {
    const { id, status, failure: reason } = await added(me, "capybara.pdf", file);
    expect({ status, failure: reason }).toEqual({ status: "failed", failure: { code, text: expect.stringContaining(text), again: false } });
    expect((await documentsOf(me).search("capybara")).filter(({ documentId }) => documentId === id)).toEqual([]);
    expect((await storedFor(me.workspaceId)).passages.filter((passage) => passage.document_id === id)).toEqual([]);
  });

  it("because Google's limit is reached can be tried again", async () => {
    vi.stubEnv("AI_MODE", "live");
    fakeGoogle(() => Response.json({ error: { details: [{ quotaId: "EmbedContentRequestsPerDay" }] } }, { status: 429 }));
    const { id, status, failure: reason } = await added(me, "lemur.md", "## Lemur\n\nlemur");
    expect({ status, failure: reason }).toMatchObject({ status: "failed", failure: { code: "rate_limited", again: true } });
    vi.stubEnv("AI_MODE", "recorded");
    const documents = documentsOf(me);
    expect(await answer(await documents.retry(id))).toMatchObject({ status: 202, body: { id, status: "processing", failure: null } });
    await documents.scheduled().at(-1)!();
    expect(await documents.search("lemur")).toMatchObject([{ documentId: id }]);
  });
});

describe("processing that stops halfway", () => {
  /** Starts processing and holds it at its second batch. `release` lets it go on. */
  async function halfway(name: string) {
    vi.stubEnv("AI_MODE", "live");
    let release = () => {};
    let arrived = () => {};
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    fakeGoogle(async (attempt, init) => {
      if (attempt === 2) {
        arrived();
        await held;
      }
      return batchReply(init);
    });
    const documents = documentsOf(me);
    const { id } = await (await documents.upload(`${name}.md`, Array.from({ length: 60 }, (_, n) => `## Part ${n}\n\n${name} ${n}`).join("\n\n"))).json();
    const work = Promise.resolve(documents.scheduled().at(-1)!());
    await waiting;
    return { id: id as string, documents, work, release };
  }
  const passagesOf = async (id: string) => (await storedFor(me.workspaceId)).passages.filter((passage) => passage.document_id === id);
  const statusOf = async (id: string) => (await documentsOf(me).own()).find((one) => one.id === id);

  it("leaves nothing to find, shows as failed after 10 minutes, and a retry finishes once", async () => {
    const { id, documents, work, release } = await halfway("walrus");
    expect(await passagesOf(id)).toEqual([]);
    expect(await documents.search("walrus")).toEqual([]);
    await rest(id, "9 minutes 50 seconds");
    expect(await statusOf(id)).toMatchObject({ status: "processing", failure: null });
    expect(await answer(await documents.retry(id))).toMatchObject({
      status: 409, body: { code: "state_conflict", detail: "This document is still being processed.", current: { id, status: "processing" } },
    });
    await rest(id, "10 minutes");
    expect(await statusOf(id)).toMatchObject({ status: "failed", failure: { code: "stalled", again: true } });
    expect(await documents.search("walrus")).toEqual([]);

    const before = documents.scheduled().length;
    const retries = await Promise.all([documents.retry(id), documents.retry(id), documents.retry(id)]);
    expect(retries.map(({ status }) => status).sort()).toEqual([202, 409, 409]);
    expect(documents.scheduled()).toHaveLength(before + 1);
    await documents.scheduled().at(-1)!();
    expect(await passagesOf(id)).toHaveLength(60);
    const finished = await pool().query("select * from public.documents where id = $1", [id]);
    const ids = async () => (await pool().query("select id from public.passages where document_id = $1 order by position", [id])).rows;
    const passages = await ids();

    // The first attempt wakes up. It is no longer its turn.
    release();
    await work;
    expect(await ids()).toEqual(passages);
    expect((await pool().query("select * from public.documents where id = $1", [id])).rows).toEqual(finished.rows);
    expect(await answer(await documents.retry(id))).toMatchObject({ status: 409, body: { detail: "This document is already searchable." } });
  });

  it("cannot overwrite the attempt that took over and is still at work", async () => {
    const { id, documents, work, release } = await halfway("narwhal");
    await rest(id, "11 minutes");
    expect((await documents.retry(id)).status).toBe(202);
    release();
    await work;
    // Neither finished nor failed by the old one.
    expect(await statusOf(id)).toMatchObject({ status: "processing" });
    expect(await passagesOf(id)).toEqual([]);
    await documents.scheduled().at(-1)!();
    expect(await passagesOf(id)).toHaveLength(60);
  });

  it("saves nothing when the document is deleted meanwhile", async () => {
    const { id, documents, work, release } = await halfway("manatee");
    expect((await documents.remove(id)).status).toBe(204);
    release();
    await work;
    const { documents: rows, passages, files } = await storedFor(me.workspaceId);
    expect(rows.map((row) => row.id)).not.toContain(id);
    expect(passages.map((passage) => passage.document_id)).not.toContain(id);
    expect(files).not.toContain(id);
  });

  it("all the passages appear together or not at all", async () => {
    const { id, work, release } = await halfway("dugong");
    // The last passages cannot be saved, after the first ones were.
    await pool().query(
      `insert into public.passages (workspace_id, document_id, position, document_title, locator, body, embedding, embedding_model)
       values ($1, $2, 60, 'x', 'x', 'x', array_fill(1, array[3072])::extensions.vector, 'x')`, [me.workspaceId, id]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    release();
    await work;
    expect(await passagesOf(id)).toMatchObject([{ position: 60 }]);
    expect(await statusOf(id)).toMatchObject({ status: "failed", failure: { code: "internal", again: true } });
  });
});

describe("the file store", () => {
  const filesOf = async (member: Guest) => (await storedFor(member.workspaceId)).files;
  /** Lets requests to Supabase Storage with this method fail. */
  function brokenStore(method: string) {
    const real = globalThis.fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      String(input instanceof Request ? input.url : input).includes("/storage/v1/") && init?.method === method
        ? Promise.resolve(Response.json({ message: "down" }, { status: 500 })) : real(input, init));
  }

  it("refusing a file leaves no document", async () => {
    const mine = await owner();
    brokenStore("POST");
    expect(await answer(await documentsOf(mine).upload("a.md", MARKDOWN))).toMatchObject({ status: 503, body: { code: "provider_unavailable" } });
    expect(documentsOf(mine).scheduled()).toEqual([]);
    vi.restoreAllMocks();
    expect(await storedFor(mine.workspaceId)).toEqual({ documents: [], passages: [], files: [] });
  });

  it("failing at a deletion leaves a file that no document names", async () => {
    const { id } = await added(me, "gecko.md", "## Gecko\n\ngecko");
    brokenStore("DELETE");
    expect((await documentsOf(me).remove(id)).status).toBe(204);
    vi.restoreAllMocks();
    const { documents, files } = await storedFor(me.workspaceId);
    expect(documents.map((row) => row.id)).not.toContain(id);
    expect(files).toContain(id);
    expect(await documentsOf(me).search("gecko")).toEqual([]);
  });

  it("loses a file that was left behind at the next upload or deletion, and no other", async () => {
    const [mine, other] = [await owner(), await owner()];
    const kept = await added(mine, "kept.md", "## Kept\n\nkept");
    const theirs = await added(other, "theirs.md", "## Theirs\n\ntheirs");
    /** Deletes a document whose file stays behind, in both workspaces. */
    const leave = async () => {
      const ids = [(await added(mine, "a.md", "## A\n\na")).id, (await added(other, "a.md", "## A\n\na")).id];
      brokenStore("DELETE");
      expect((await documentsOf(mine).remove(ids[0]!)).status).toBe(204);
      expect((await documentsOf(other).remove(ids[1]!)).status).toBe(204);
      vi.restoreAllMocks();
      expect(await filesOf(mine)).toContain(ids[0]);
      return ids as [string, string];
    };
    const [first, theirFirst] = await leave();
    const { id: uploaded } = await added(mine, "b.md", "## B\n\nb");
    expect(await filesOf(mine)).toEqual([kept.id, uploaded].sort());
    expect(await filesOf(other)).toEqual([theirs.id, theirFirst].sort());
    expect(first).not.toBe(theirFirst);

    await pool().query("delete from public.documents where id = $1", [uploaded]);
    expect((await documentsOf(mine).remove(kept.id)).status).toBe(204);
    expect(await filesOf(mine)).toEqual([]);
    // Every file that has a row still opens.
    await documentsOf(other).remove(theirs.id);
    expect(await filesOf(other)).toEqual([]);
  });

  it("keeps a file that is uploaded while another request looks for left ones", async () => {
    const mine = await owner();
    const { id: old } = await added(mine, "old.md", "## Old\n\nold");
    // Another upload stores its file just after the list was read, and one just before.
    const real = globalThis.fetch;
    const uploads: string[] = [];
    let busy = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (busy || !String(input instanceof Request ? input.url : input).includes("/object/list/")) return real(input, init);
      busy = true;
      const upload = async () => uploads.push((await (await documentsOf(mine).upload("new.md", MARKDOWN)).json()).id);
      await upload();
      const reply = await real(input, init);
      await upload();
      return reply;
    });
    expect((await documentsOf(mine).remove(old)).status).toBe(204);
    vi.restoreAllMocks();
    expect(uploads).toHaveLength(2);
    expect(await filesOf(mine)).toEqual(uploads.sort());
    for (const id of uploads) await documentsOf(mine).remove(id);
  });

  it("failing while left files are removed does not fail the request", async () => {
    const mine = await owner();
    const real = globalThis.fetch;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      String(input instanceof Request ? input.url : input).includes("/object/list/") ? Promise.reject(new Error("down")) : real(input, init));
    const { id, status } = await added(mine, "a.md", "## A\n\na");
    expect(status).toBe("ready");
    expect((await documentsOf(mine).remove(id)).status).toBe(204);
    expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual(["left_files_not_removed", "left_files_not_removed"]);
  });

  it("without the file, a retry says so", async () => {
    const { rows: [row] } = await pool().query(
      `insert into public.documents (workspace_id, title, source_name, status, progress_at)
       values ($1, 'lost', 'lost.md', 'processing', now() - interval '1 hour') returning id`, [me.workspaceId]);
    const documents = documentsOf(me);
    expect((await documents.retry(row.id)).status).toBe(202);
    await documents.scheduled().at(-1)!();
    expect((await documents.own()).find(({ id }) => id === row.id)).toMatchObject({ status: "failed", failure: { code: "file_missing", again: false } });
  });
});

describe("deleting", () => {
  it("removes the file and the passages, while saved evidence still opens", async () => {
    const { id } = await added(me, "axolotl.md", "## Regrow\n\naxolotl limbs");
    const { rows: [evidence] } = await pool().query(
      `with investigation as (
         insert into public.investigations (workspace_id, incident_id) values ($1, $3) returning id
       ), run as (
         insert into public.runs (workspace_id, investigation_id, kind) select $1, id, 'initial' from investigation returning id, investigation_id
       )
       insert into public.evidence (workspace_id, investigation_id, run_id, label, kind, source, locator, snapshot)
       select $1, run.investigation_id, run.id, 'R1', 'passage', 'passage:' || p.id, p.document_title || ' / ' || p.locator, p.body
       from run, public.passages p where p.document_id = $2 returning id`, [me.workspaceId, id, await failure(me)]);
    expect((await documentsOf(me).remove(id)).status).toBe(204);
    expect(await documentsOf(me).search("axolotl")).toEqual([]);
    const { documents, passages, files } = await storedFor(me.workspaceId);
    expect(documents.map((row) => row.id)).not.toContain(id);
    expect(passages.map((passage) => passage.document_id)).not.toContain(id);
    expect(files).not.toContain(id);
    const { GET } = await import("@/app/api/evidence/[id]/route");
    const reply = await visitorOf(me, () => GET(new Request(`https://${HOST}/api/evidence/x`), { params: Promise.resolve({ id: evidence.id }) }));
    expect(await answer(reply)).toMatchObject({ status: 200, body: { locator: "axolotl / Regrow", snapshot: "axolotl limbs" } });
    expect((await documentsOf(me).remove(id)).status).toBe(404);
  });

  it("and retrying need an own document: the library and other workspaces look like nothing", async () => {
    const other = await owner();
    const theirs = await added(other, "secret.md", "## Secret\n\nquokka");
    await pool().query("update public.documents set status = 'failed' where id = $1", [theirs.id]);
    const library = async () => (await pool().query("select d.*, (select count(*) from public.passages where document_id = d.id) from public.documents d where workspace_id is null order by id")).rows;
    const before = [await library(), await storedFor(other.workspaceId)];
    const shared = (await documentsOf(me).list()).find((one) => one.library)!;
    for (const id of [shared.id, theirs.id, randomUUID(), "not-an-id", "' or 1=1 --"]) {
      for (const act of ["retry", "remove"] as const) {
        expect(await answer(await documentsOf(me)[act](id)), `${act} ${id}`).toMatchObject({ status: 404, body: { code: "not_found", detail: "Document not found." } });
      }
    }
    for (const act of ["retry", "remove"] as const) expect((await documentsOf(other)[act](theirs.id, { origin: "https://evil.test" })).status).toBe(403);
    expect([await library(), await storedFor(other.workspaceId)]).toEqual(before);
    expect((await documentsOf(other).remove(theirs.id)).status).toBe(204);
  });
});
