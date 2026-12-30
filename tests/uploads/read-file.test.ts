import { describe, expect, it } from "vitest";
import { kindOf, readPassages } from "@/server/knowledge/read-file";
import { MAX_FILE_BYTES, MAX_PAGES } from "@/server/knowledge/vocabulary";
import { bombPdf, busyPdf, lockedPdf, picturePdf, textPdf } from "./files";

const bytes = (text: string | Buffer) => Uint8Array.from(Buffer.from(text as string));
const read = (file: string | Buffer) => readPassages(bytes(file));
const failsWith = (file: string | Buffer, code: string) => expect(read(file)).rejects.toMatchObject({ code });

describe("the kind of a file", () => {
  it.each([
    ["a PDF", textPdf(["Hi"]), "pdf"],
    ["Markdown", "# Títle\r\n\ttext ✓", "markdown"],
    ["a Windows program", Buffer.from("MZ\x90\0\x03\0\0\0", "latin1"), null],
    ["a Linux program", Buffer.from("\x7fELF\x02\x01\x01", "latin1"), null],
    ["an archive", Buffer.from("PK\x03\x04", "latin1"), null],
    ["text in UTF-16", Buffer.from("# Title", "utf16le"), null],
    ["text in Latin-1", Buffer.from("caf\xe9", "latin1"), null],
  ])("comes from its content: %s", (_, file, kind) => expect(kindOf(bytes(file))).toBe(kind));
});

describe("a PDF", () => {
  it("gives the text of each page, and names the page", async () => {
    expect(await read(textPdf(["Restart the worker", "then wait"], ["Second page"]))).toEqual({
      title: null,
      passages: [{ locator: "Page 1", body: "Restart the worker\nthen wait" }, { locator: "Page 2", body: "Second page" }],
    });
  });

  it("fails with its own reason", async () => {
    await failsWith(picturePdf(), "no_text");
    await failsWith(lockedPdf(), "password");
    await failsWith("%PDF-1.4\nnothing else", "damaged");
    await failsWith(textPdf(...Array(MAX_PAGES + 1).fill(["x"])), "too_long");
    await failsWith(textPdf(...Array(MAX_PAGES).fill(Array(50).fill("x".repeat(50)))), "too_long");
  }, 30_000);

  it("cannot take much memory or time, and never blocks the server", async () => {
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 20);
    const small = bombPdf(500);
    expect(small.length).toBeLessThan(1024 * 1024);
    const before = process.memoryUsage().rss;
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss - before)), 50);
    last = performance.now();
    longest = 0;
    await failsWith(small, "too_complex");
    const busy = bytes(busyPdf());
    expect(busy.length).toBeLessThan(MAX_FILE_BYTES);
    last = performance.now();
    const started = performance.now();
    await expect(readPassages(busy, 3_000)).rejects.toMatchObject({ code: "too_complex" });
    clearInterval(beat);
    clearInterval(watch);
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(longest).toBeLessThan(1_500);
    expect(most).toBeLessThan(700 * 1024 * 1024);
  }, 60_000);
});

describe("Markdown", () => {
  it("fails when it has no text or too much", async () => {
    await failsWith("# Only a title\n\n---\n", "no_text");
    await failsWith("# T\n\nx\n".repeat(201), "too_long");
    await failsWith("word ".repeat(100_000), "too_long");
  });

  it("is read quickly even when made to be slow", async () => {
    const started = performance.now();
    await read(`# ${" ".repeat(170_000)}x\n${`# ${" ".repeat(290)}x\n`.repeat(190)}# ${"#".repeat(170_000)}x`).catch(() => {});
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
