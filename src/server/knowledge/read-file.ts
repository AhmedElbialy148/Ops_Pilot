import "server-only";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { splitMarkdown, splitPages } from "./split.mjs";
import { DocumentFailure, MAX_PAGES, MAX_PASSAGES, type FailureCode } from "./vocabulary";

const READ_MS = 20_000;
const MEMORY_MB = 256;
/** What MAX_PASSAGES full passages can hold. */
const MAX_TEXT = MAX_PASSAGES * 1_800;

export type FileKind = "pdf" | "markdown";
export type Passage = { locator: string; body: string };

/** Judged by the content only: the name and the type that a browser sends can be anything. Null when it is neither. */
export function kindOf(bytes: Uint8Array): FileKind | null {
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") return "pdf";
  const text = textOf(bytes);
  // Programs, pictures and archives have such characters, and text in UTF-16 has them too.
  return text === null || /[\0-\x08\x0e-\x1f\x7f]/.test(text) ? null : "markdown";
}

function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Fails with a DocumentFailure. A PDF has no title of its own that can be trusted to be one. */
export async function readPassages(bytes: Uint8Array, limitMs = READ_MS): Promise<{ title: string | null; passages: Passage[] }> {
  let read: { title: string | null; passages: Passage[] };
  if (kindOf(bytes) === "pdf") {
    // Postgres cannot store the character zero, and the others are not text either.
    const pages = (await readPdf(bytes, limitMs)).map((text) => text.replace(/[\0-\x08\x0b-\x1f\x7f]/g, " "));
    read = { title: null, passages: splitPages(pages) };
  } else {
    const text = textOf(bytes) ?? "";
    if (text.length > MAX_TEXT) throw new DocumentFailure("too_long");
    read = splitMarkdown(text);
  }
  if (!read.passages.some(({ body }) => /[\p{L}\p{N}]/u.test(body))) throw new DocumentFailure("no_text");
  if (read.passages.length > MAX_PASSAGES) throw new DocumentFailure("too_long");
  return read;
}

/** The text of each page. Works in a thread with its own limits and without this server's settings. */
function readPdf(bytes: Uint8Array, limitMs: number): Promise<string[]> {
  // Not for the bundler: it would add the whole repository to this function. next.config.ts names what is needed.
  const file = path.join(/* turbopackIgnore: true */ process.cwd(), "src", "server", "knowledge", "read-pdf.mjs");
  const worker = new Worker(file, {
    workerData: { bytes, maxPages: MAX_PAGES, maxText: MAX_TEXT },
    env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
  });
  return new Promise<string[]>((resolve, reject) => {
    const failed = (code: FailureCode) => reject(new DocumentFailure(code));
    const timer = setTimeout(() => failed("too_complex"), limitMs);
    worker.on("message", (reply: { pages: string[] } | { failure: FailureCode }) =>
      "pages" in reply ? resolve(reply.pages) : failed(reply.failure));
    worker.on("error", (error: NodeJS.ErrnoException) =>
      error.code === "ERR_WORKER_OUT_OF_MEMORY" ? failed("too_complex") : reject(error));
    worker.on("exit", () => {
      clearTimeout(timer);
      // Does nothing after an answer.
      reject(new Error("The PDF reader ended without an answer"));
    });
  }).finally(() => worker.terminate());
}
