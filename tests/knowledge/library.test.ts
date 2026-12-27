import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it, describe } from "vitest";
import { ANSWERS } from "@/server/demo-shop/answers";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { COMPONENTS, CAUSE_CATEGORIES } from "@/server/demo-shop/vocabulary";
import { splitMarkdown } from "@/server/knowledge/split.mjs";
import { readEmbeddings, readLibrary } from "../../scripts/seed-library.mjs";

const library = readLibrary();
const text = ({ sourceName }: { sourceName: string }) => readFileSync(path.join("content/library", sourceName), "utf8");

describe("the library", () => {
  it("has at least 8 documents with different titles, in passages of a sensible size", () => {
    expect(library.length).toBeGreaterThanOrEqual(8);
    expect(new Set(library.map(({ title }) => title)).size).toBe(library.length);
    for (const { passages } of library) {
      expect(passages.length).toBeGreaterThanOrEqual(3);
      expect(new Set(passages.map(({ locator }) => locator)).size).toBe(passages.length);
      for (const { body } of passages) expect(body.length).toBeLessThanOrEqual(1_800);
    }
  });

  it.each(library)("$sourceName gives general guidance and no evaluation answer", (document) => {
    const content = text(document).toLowerCase();
    const now = new Date();
    const forbidden = [
      ...Object.values(ANSWERS).flatMap(({ component, causeCategory, decisiveEvidence: { log, change } }) => [
        component, causeCategory, log, ...(change ? [change] : []),
      ]),
      ...COMPONENTS, ...Object.keys(CAUSE_CATEGORIES),
      ...SCENARIOS.flatMap((scenario) => {
        const { logs, changes } = scenario.build(now);
        return [
          scenario.effect, scenario.service, ...logs.map((log) => log.message),
          ...changes.flatMap((change) => [change.reference, change.summary]),
        ];
      }),
      "search-index-b", "search_index_host", "schemaversion", "notafter", "await_ms", "demo", "scenario", "opspilot",
    ];
    expect(forbidden.length).toBeGreaterThan(100);
    expect(forbidden.filter((words) => content.includes(words.toLowerCase()))).toEqual([]);
  });

  it("has a recorded embedding for exactly its present passages", () => {
    // Fails after an edit. Then run: node --env-file=.env.local scripts/seed-library.mjs --record
    const { model, passages } = readEmbeddings();
    expect(model).toBe("gemini-embedding-001");
    expect([...passages.keys()].sort()).toEqual(library.flatMap((d) => d.passages.map(({ hash }) => hash)).sort());
    for (const recorded of passages.values()) expect(Buffer.from(recorded, "base64").length).toBe(3072 * 4);
  });

  it("has recorded the example searches that the screen offers", () => {
    const page = readFileSync("src/app/(console)/knowledge/page.tsx", "utf8");
    const examples = JSON.parse(/const EXAMPLES = (\[.*?\]);/s.exec(page)![1]!) as string[];
    const { queries } = JSON.parse(readFileSync("content/library/queries.json", "utf8"));
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(Object.keys(queries)).toContain(example.toLowerCase());
  });
});

describe("splitting Markdown", () => {
  it("names each passage by its headings", () => {
    const { title, passages } = splitMarkdown("# Title\r\n\r\nIntro\n\n## A\n\none\n\n### B\n\ntwo\n\n## C\n\n## D ##\nthree");
    expect(title).toBe("Title");
    expect(passages).toEqual([
      { locator: "Summary", body: "Intro" },
      { locator: "A", body: "one" },
      { locator: "A › B", body: "two" },
      { locator: "D", body: "three" },
    ]);
  });

  it("does not take a comment in a code block for a heading", () => {
    const { passages } = splitMarkdown("# T\n\n## Run\n\n```sh\n# stop first\nstop\n```\n\n## Next\n\nok");
    expect(passages.map(({ locator }) => locator)).toEqual(["Run", "Next"]);
    expect(passages[0]!.body).toContain("# stop first");
  });

  it("divides a long section and loses no text", () => {
    const paragraphs = Array.from({ length: 9 }, (_, n) => `${n} ${"word ".repeat(90)}`.trim());
    const endless = "x".repeat(4_000);
    const { passages } = splitMarkdown(`# T\n\n## Long\n\n${[...paragraphs, endless].join("\n\n")}`);
    expect(passages.length).toBeGreaterThan(3);
    expect(passages[0]!.locator).toBe(`Long (part 1 of ${passages.length})`);
    for (const { body } of passages) expect(body.length).toBeLessThanOrEqual(1_800);
    expect(passages.map(({ body }) => body).join("").replace(/\s/g, "")).toBe([...paragraphs, endless].join("").replace(/\s/g, ""));
  });
});
