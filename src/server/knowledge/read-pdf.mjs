// Runs in its own thread, started by read-file.ts, so that a PDF made to do harm can be stopped at any point. Plain
// JavaScript, because the finished build loads this file as it is (next.config.ts, outputFileTracingIncludes).
import { parentPort, workerData } from "node:worker_threads";

/** A few kilobytes can unpack to gigabytes, outside the memory that the limits of a thread count. */
const MAX_UNPACKED = 32 * 1024 * 1024;

const { bytes, maxPages, maxText } = workerData;

let tooBig = false;
globalThis.Uint8Array = new Proxy(Uint8Array, {
  construct(target, args, newTarget) {
    if (typeof args[0] === "number" && args[0] > MAX_UNPACKED) {
      tooBig = true;
      throw new RangeError("Too much data");
    }
    return Reflect.construct(target, args, newTarget);
  },
});
// PDF.js then unpacks everything into the arrays above.
Reflect.deleteProperty(globalThis, "DecompressionStream");

/** @returns {Promise<{ pages: string[] } | { failure: string }>} */
async function read() {
  // Loaded after the limits are in place.
  const { getDocument } = await import("unpdf/pdfjs");
  const pdf = await getDocument({
    data: bytes, verbosity: 0, isEvalSupported: false, useWasm: false, useSystemFonts: false, disableFontFace: true,
  }).promise;
  if (pdf.numPages > maxPages) return { failure: "too_long" };
  const pages = [];
  let length = 0;
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    page.cleanup();
    if (tooBig) return { failure: "too_complex" };
    const text = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
    length += text.length;
    if (length > maxText) return { failure: "too_long" };
    pages.push(text);
  }
  return { pages };
}

parentPort?.postMessage(await read().catch((error) => ({
  failure: tooBig ? "too_complex" : error?.name === "PasswordException" ? "password" : "damaged",
})));
