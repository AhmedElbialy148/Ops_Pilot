// Loads the shared library from content/library. Safe to run again. It never touches documents of a workspace.
// Usage: node scripts/seed-library.mjs            into DATABASE_URL, otherwise the local database
//        node scripts/seed-library.mjs --record   after editing the library: asks Google for the missing embeddings.
//                                                 Needs GOOGLE_API_KEY, for example with node --env-file=.env.local
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { splitMarkdown } from "../src/server/knowledge/split.mjs";

const folder = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "content", "library");
const MODEL = "gemini-embedding-001";
const DIMENSIONS = 3072;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const readJson = (name) => JSON.parse(readFileSync(path.join(folder, name), "utf8"));

/** Every document in content/library. Each passage has the text that is embedded, and its hash. */
export function readLibrary() {
  return readdirSync(folder).filter((name) => name.endsWith(".md")).sort().map((sourceName) => {
    const { title, passages } = splitMarkdown(readFileSync(path.join(folder, sourceName), "utf8"));
    if (!title || passages.length === 0) throw new Error(`${sourceName} needs a title and some text.`);
    return {
      sourceName,
      title,
      passages: passages.map(({ locator, body }) => {
        const embedded = `${title}\n${locator}\n\n${body}`;
        return { locator, body, embedded, hash: sha256(embedded) };
      }),
    };
  });
}

/** The recorded embedding of each passage, by hash. Stored as base64 of 32-bit floats. */
export function readEmbeddings() {
  const { model, passages } = readJson("embeddings.json");
  return { model, passages: new Map(Object.entries(passages)) };
}

function decode(base64) {
  const bytes = Uint8Array.from(Buffer.from(base64, "base64"));
  return [...new Float32Array(bytes.buffer)];
}

/**
 * Makes the library in the database equal to `documents`. Call it inside a transaction.
 * @param {Pick<import("pg").ClientBase, "query">} db
 */
export async function storeLibrary(db, documents = readLibrary(), embeddings = readEmbeddings()) {
  // One at a time: tests and the app can start together.
  await db.query("select pg_advisory_xact_lock(hashtext('seed_library'))");
  const { rows } = await db.query("select source_name, content_hash from public.documents where workspace_id is null");
  const stored = new Map(rows.map((row) => [row.source_name, row.content_hash]));
  const changed = documents
    .map((document) => ({
      ...document,
      contentHash: sha256([embeddings.model, document.title, ...document.passages.map(({ hash }) => hash)].join("\n")),
    }))
    .filter(({ sourceName, contentHash }) => stored.get(sourceName) !== contentHash);
  const names = documents.map(({ sourceName }) => sourceName);
  await db.query(
    "delete from public.documents where workspace_id is null and (source_name <> all ($1) or source_name = any ($2))",
    [names, changed.map(({ sourceName }) => sourceName)],
  );
  for (const { sourceName, title, contentHash, passages } of changed) {
    const vectors = passages.map(({ hash }) => {
      const recorded = embeddings.passages.get(hash);
      if (!recorded) throw new Error(`${sourceName} was changed. Record its embeddings: node --env-file=.env.local scripts/seed-library.mjs --record`);
      return JSON.stringify(decode(recorded));
    });
    const added = await db.query(
      `insert into public.documents (title, source_name, content_hash, status) values ($1, $2, $3, 'ready') returning id`,
      [title, sourceName, contentHash],
    );
    await db.query(
      `insert into public.passages (document_id, position, document_title, locator, body, embedding, embedding_model)
       select $1, n, $2, locator, body, embedding::extensions.vector, $3
       from unnest($4::text[], $5::text[], $6::text[]) with ordinality as t (locator, body, embedding, n)`,
      [added.rows[0].id, title, embeddings.model, passages.map((p) => p.locator), passages.map((p) => p.body), vectors],
    );
  }
  return { documents: documents.length, changed: changed.length };
}

/** @param {string} databaseUrl */
export async function seedLibrary(databaseUrl) {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    await db.query("begin");
    const result = await storeLibrary(db);
    await db.query("commit");
    return result;
  } finally {
    // An open transaction is undone when its connection ends.
    await db.end();
  }
}

/** One request for up to 100 texts. Waits and repeats when Google is busy. */
async function embed(texts, taskType) {
  const key = process.env.GOOGLE_API_KEY;
  if (!key) throw new Error("Set GOOGLE_API_KEY.");
  for (let attempt = 1; ; attempt++) {
    const reply = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:batchEmbedContents`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        requests: texts.map((text) => ({ model: `models/${MODEL}`, content: { parts: [{ text }] }, taskType })),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    console.log(`Google answered ${reply.status} for ${texts.length} texts.`);
    if (reply.ok) {
      const vectors = (await reply.json()).embeddings.map(({ values }) => values);
      if (vectors.length !== texts.length || vectors.some((v) => v.length !== DIMENSIONS)) throw new Error("Unexpected reply.");
      return vectors.map((values) => Buffer.from(new Float32Array(values).buffer).toString("base64"));
    }
    if (attempt === 4 || (reply.status !== 429 && reply.status < 500)) throw new Error("No embeddings recorded.");
    await new Promise((resolve) => setTimeout(resolve, 20_000 * attempt));
  }
}

/** Keeps what is recorded, adds what is missing and drops what is no longer used. */
async function record(file, wanted, field, taskType) {
  let old = { model: MODEL, [field]: {} };
  try {
    old = readJson(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const known = old.model === MODEL ? old[field] : {};
  const missing = [...wanted].filter(([id]) => !known[id]);
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    const vectors = await embed(batch.map(([, text]) => text), taskType);
    batch.forEach(([id], index) => (known[id] = vectors[index]));
  }
  const kept = Object.fromEntries([...wanted.keys()].map((id) => [id, known[id]]));
  writeFileSync(path.join(folder, file), `${JSON.stringify({ model: MODEL, [field]: kept }, null, 1)}\n`);
  console.log(`${file}: ${wanted.size} recorded, ${missing.length} new.`);
}

async function main() {
  if (process.argv.includes("--record")) {
    const passages = readLibrary().flatMap((document) => document.passages);
    await record("embeddings.json", new Map(passages.map((p) => [p.hash, p.embedded])), "passages", "RETRIEVAL_DOCUMENT");
    // To record another search, add its lower-case text to queries.json with an empty value.
    const queries = Object.keys(readJson("queries.json").queries);
    await record("queries.json", new Map(queries.map((text) => [text, text])), "queries", "RETRIEVAL_QUERY");
    return;
  }
  const url = process.env.DATABASE_URL ?? (await import("./dev.mjs")).readLocalSettings()?.DATABASE_URL;
  if (!url) throw new Error("Local Supabase is not running. Start it with: npx supabase start");
  const { documents, changed } = await seedLibrary(url);
  console.log(`Library in ${new URL(url).host}: ${documents} documents, ${changed} updated.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    // A database error can contain connection details, so only its code is shown.
    console.error(`\nCannot load the library: ${error.code ?? error.message}\n`);
    process.exitCode = 1;
  });
}
