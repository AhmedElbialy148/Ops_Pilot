// Plain JavaScript, because scripts/seed-library.mjs uses it without a build.

/** Longer sections are divided between paragraphs, so that one passage stays about one thing. */
const MAX_LENGTH = 1_800;

/**
 * Splits Markdown at its headings. The first level-1 heading is the title. The text before the next heading is
 * called "Summary".
 * @param {string} markdown
 * @returns {{ title: string | null, passages: { locator: string, body: string }[] }}
 */
export function splitMarkdown(markdown) {
  /** @type {string | null} */
  let title = null;
  /** @type {string[]} */
  let path = [];
  /** @type {{ locator: string, lines: string[] }[]} */
  const sections = [{ locator: "Summary", lines: [] }];
  let fence = "";
  for (const line of markdown.split(/\r?\n/)) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (fence ? mark.startsWith(fence) : mark) fence = fence ? "" : mark;
    // A # inside a code block is a comment, not a heading.
    const heading = fence || mark ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!heading) {
      sections.at(-1)?.lines.push(line);
      continue;
    }
    const level = (heading[1] ?? "").length;
    const text = heading[2] ?? "";
    if (level === 1 && title === null) {
      title = text;
      continue;
    }
    path = [...path.slice(0, Math.max(0, level - 2)), text];
    sections.push({ locator: path.join(" › ").slice(0, 250), lines: [] });
  }
  const passages = sections.flatMap(({ locator, lines }) => {
    const parts = divide(lines.join("\n").trim());
    return parts.map((body, index) => ({
      locator: parts.length > 1 ? `${locator} (part ${index + 1} of ${parts.length})` : locator,
      body,
    }));
  });
  return { title, passages };
}

/** @param {string} text */
function divide(text) {
  /** @type {string[]} */
  const parts = [];
  // A paragraph that is too long by itself is cut at a space where possible.
  const pieces = text.split(/\n{2,}/).flatMap((paragraph) =>
    paragraph.length <= MAX_LENGTH ? [paragraph]
      : paragraph.match(new RegExp(`[^]{1,${MAX_LENGTH}}(?=\\s|$)|[^]{1,${MAX_LENGTH}}`, "g")) ?? []);
  for (const piece of pieces.map((part) => part.trim()).filter(Boolean)) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + piece.length + 2 <= MAX_LENGTH) parts[parts.length - 1] = `${last}\n\n${piece}`;
    else parts.push(piece);
  }
  return parts;
}
