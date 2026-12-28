import "server-only";
import { clean } from "@/server/agent/text";
import { maskText } from "@/server/intake/mask";

// Text from logs, changes, documents, people and the AI model is hostile until it went through one of the functions below.
// They write CommonMark that GitHub also shows as plain text: nothing in it can become a heading, list, link or image.

/** Control characters except tab and line feed, and invisible ones that reorder or hide text. Joiners stay: some scripts need them. */
const INVISIBLE = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}]/gu;

/** The text itself: one kind of line end, nothing invisible, and secrets masked once more. */
export const plain = (text: string) =>
  maskText(text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n").replace(INVISIBLE, ""));

/** GitHub makes links of these by itself, also when they are escaped, but not inside a code span. */
const LINKS_ITSELF = /:\/\/|www\.|@|#\d|\bGH-\d/i;

const longestRun = (text: string, pattern: RegExp) => Math.max(0, ...Array.from(text.matchAll(pattern), ([run]) => run.length));

function codeSpan(word: string): string {
  const mark = "`".repeat(longestRun(word, /`+/g) + 1);
  // The parser removes one space on each side.
  const gap = word.startsWith("`") || word.endsWith("`") ? " " : "";
  return `${mark}${gap}${word}${gap}${mark}`;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

const escapeWord = (word: string) =>
  LINKS_ITSELF.test(word) ? codeSpan(word) : word.replace(/[\\`*_[\]~|#$]/g, "\\$&").replace(/[&<>]/g, (char) => ENTITIES[char]!);

function escapeLine(line: string): string {
  const words = line.split(/\s+/).filter(Boolean).map(escapeWord).join(" ");
  // What starts a list, a heading of the line above, a rule or a table at the beginning of a line.
  return words.replace(/^[-+=:]/, "\\$&").replace(/^(\d+)([.)])/, "$1\\$2");
}

/** One line of text, for a heading, a list item or after a label. */
export const inline = (text: string, max: number) => escapeLine(clean(plain(text).replace(/\s+/g, " ").trim(), max)) || "(no text)";

/** Each line becomes a paragraph, so no line can change the meaning of the one before it. */
export const paragraphs = (text: string, max: number) =>
  clean(plain(text).trim(), max).split("\n").map(escapeLine).filter(Boolean).join("\n\n") || "(no text)";

/** The text exactly as it is, in a block that it cannot close. */
export function quoted(text: string, max: number): string {
  const whole = plain(text);
  const shown = clean(whole, max);
  const fence = "`".repeat(Math.max(3, longestRun(shown, /`+|~+/g) + 1));
  const note = whole.length > max ? `\n\nOnly the beginning is shown. The saved copy has ${whole.length} characters.` : "";
  return `${fence}text\n${shown}\n${fence}${note}`;
}
