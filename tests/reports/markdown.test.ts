import { describe, expect, it } from "vitest";
import { inline, paragraphs, plain, quoted } from "@/server/reports/markdown";
import { blocksOf, HOSTILE, shown } from "./helpers";

// No Markdown parser is installed, so these tests check the escaping itself, by the rules of CommonMark and GitHub.

/** Nothing for a parser to interpret, wherever in a line the text is put. */
function expectHarmless(markdown: string) {
  for (const line of markdown.split("\n\n")) {
    const { bare } = shown(line);
    expect(bare, line).not.toMatch(/[\\`*_[\]<>~|#$&\n]|:\/\/|www\.|@/i);
    // Indentation, lists, underlines of headings, rules, tables.
    expect(line).not.toMatch(/^(\s|[-+=:]|\d+[.)])/);
  }
}

describe("text in a line", () => {
  it.each([
    ["Payments fail in payment-service, since 12:30.", "Payments fail in payment-service, since 12:30."],
    ["# Heading", "\\# Heading"],
    ["- item", "\\- item"],
    ["12. item", "12\\. item"],
    ["=== x", "\\=== x"],
    [":-: x", "\\:-: x"],
    ["[a](b) ![c](d)", "\\[a\\](b) !\\[c\\](d)"],
    ["<b>&lt;", "&lt;b&gt;&amp;lt;"],
    ["DB_POOL_MAX *now* ~~x~~ a|b $x$", "DB\\_POOL\\_MAX \\*now\\* \\~\\~x\\~\\~ a\\|b \\$x\\$"],
    ["see https://evil.example/a_b now", "see `https://evil.example/a_b` now"],
    ["WWW.evil.example", "`WWW.evil.example`"],
    ["ask @octocat about #12, a/b#3 and GH-4", "ask `@octocat` about `#12,` `a/b#3` and `GH-4`"],
    ["`@a`", "`` `@a` ``"],
    ["C:\\temp", "C:\\\\temp"],
    ["one\n# two\r\nthree\u2028four", "one \\# two three four"],
    ["\u202Eevil\u202C a\u200Bb \u001b[31m", "evil ab \\[31m"],
    [" \u200B ", "(no text)"],
  ])("%j becomes %j", (text, expected) => expect(inline(text, 200)).toBe(expected));

  it("masks secrets, also when invisible characters hide them, and before it is cut", () => {
    expect(inline("password=hunter22 failed", 200)).toBe("password=\\[masked\\] failed");
    expect(inline("pass\u200Bword=hunter22", 200)).not.toContain("hunter22");
    expect(inline(`${"x".repeat(20)} password=hunter22`, 34)).not.toContain("hunt");
  });

  it("is cut with a mark", () => expect(inline("a".repeat(50), 10)).toBe(`${"a".repeat(9)}…`));
});

it("no hostile text has a meaning, and the reader sees the same words", () => {
  for (const text of HOSTILE) {
    for (const markdown of [inline(text, 500), paragraphs(text, 500)]) {
      expectHarmless(markdown);
      expect(shown(markdown).text.replace(/\s+/g, " ")).toBe(plain(text).replace(/\s+/g, " ").trim());
    }
  }
});

it("neither has any mix of such texts", () => {
  // The same sequence on every run.
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const parts = [..."\\`*_[]()<>~|#$&!-+=:.@^{} \n\t1a", "```", "~~~", "www.", "://", "@a", "#1", "\r\n", ...HOSTILE];
  for (let round = 0; round < 5_000; round++) {
    const text = Array.from({ length: 1 + random(12) }, () => parts[random(parts.length)]).join("");
    for (const markdown of [inline(text, 5_000), paragraphs(text, 5_000)]) {
      expectHarmless(markdown);
      const seen = shown(markdown).text.replace(/\s+/g, " ");
      expect(seen === "(no text)" ? "" : seen, JSON.stringify(text)).toBe(plain(text).replace(/\s+/g, " ").trim());
    }
    const { outside, blocks } = blocksOf(quoted(text, 5_000));
    expect(outside, JSON.stringify(text)).toEqual([]);
    expect(blocks).toEqual([plain(text)]);
  }
});

describe("a quoted text", () => {
  it("cannot close its block", () => {
    for (const text of HOSTILE) expect(blocksOf(quoted(text, 500))).toEqual({ outside: [], blocks: [plain(text)] });
    expect(quoted("a\n```\nb", 500)).toBe("````text\na\n```\nb\n````");
    expect(quoted("~~~~~", 500)).toBe("``````text\n~~~~~\n``````");
  });

  it("keeps its lines and spaces, and masks secrets", () => {
    expect(quoted("a  b\r\n\tc: token=abc123def", 500)).toBe("```text\na  b\n\tc: token=[masked]\n```");
  });

  it("says when it was cut", () => {
    expect(quoted("a".repeat(50), 10)).toBe(`\`\`\`text\n${"a".repeat(9)}…\n\`\`\`\n\nOnly the beginning is shown. The saved copy has 50 characters.`);
  });
});
