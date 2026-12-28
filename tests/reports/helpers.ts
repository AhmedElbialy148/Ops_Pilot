/**
 * Reads text that inline() or paragraphs() wrote, by the rules of CommonMark for escapes and code spans. `text` is what a
 * reader sees. `bare` is what is left for the parser to interpret, with a space for each part that it takes literally.
 */
export function shown(markdown: string): { text: string; bare: string } {
  const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };
  let bare = "";
  const text = markdown.replace(/\\([!-/:-@[-`{-~])|&(?:amp|lt|gt);|(?<!`)(`+)(?!`)([^]*?[^`])\2(?!`)|([^])/g, (all, escaped, _, code, other) => {
    bare += other ?? " ";
    if (escaped !== undefined) return escaped;
    if (code !== undefined) return /^ .* $/.test(code) ? code.slice(1, -1) : code;
    return other ?? entities[all];
  });
  return { text, bare };
}

/** Splits a report into its lines outside code blocks, and the content of each block. */
export function blocksOf(report: string): { outside: string[]; blocks: string[] } {
  const outside: string[] = [];
  const blocks: string[] = [];
  let fence: string | null = null;
  for (const line of report.split("\n")) {
    if (fence !== null) {
      // Any run that is long enough closes it, indented by up to three spaces.
      const [, run] = /^ {0,3}(`+)[ \t]*$/.exec(line) ?? [];
      if (run && run.length >= fence.length) fence = null;
      else blocks[blocks.length - 1] += `${line}\n`;
    } else {
      const [, run] = /^ {0,3}(`{3,}|~{3,})[^`]*$/.exec(line) ?? [];
      if (run) {
        fence = run;
        blocks.push("");
      } else outside.push(line);
    }
  }
  if (fence !== null) throw new Error("A block was never closed.");
  return { outside, blocks: blocks.map((block) => block.slice(0, -1)) };
}

export const HOSTILE = [
  "# Owned heading", "Owned\n===", "Owned\n---", "> quote", "- item", "+ item", "* item", "1. item", "2) item", "***", "a | b\n--- | ---\n1 | 2",
  "Owned\n:-:", "[click](https://evil.example)", "![pixel](https://evil.example/x.png)", "[ref]: https://evil.example", "[^1]: note", "x[^1]",
  "<img src=x onerror=alert(1)>", "<!-- hidden", "<https://evil.example>", "https://evil.example/a_b", "HTTP://EVIL.example", "www.evil.example",
  "someone@evil.example", "thanks @octocat", "fixes #123", "owner/repo#7", "GH-12", "&lt;b&gt; &#35;", "**bold** _it_ ~~gone~~", "$x$ `code`",
  "```\n# Owned heading\n![a](b)\n```", "~~~~\n# Owned\n~~~~", "``@octocat`` `", "---\ntitle: owned\n---", "    # indented", "\\# \\[a](b)",
  "\u202Eevil\u202C\u200B \u0007x", "a\r# Owned\u2028# Owned\u0085# Owned", "<details><summary>x", "- [ ] task", "```````` `", "\\", "`", "``", "\\`a\\`",
];
