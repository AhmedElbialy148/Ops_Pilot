import "server-only";

/** Postgres cannot store a zero character or half of a surrogate pair. Cutting can create such a half. */
export function clean(text: string, max: number): string {
  const cut = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return cut.replace(/\0|\p{Surrogate}/gu, "\uFFFD");
}

/** Every string inside a JSON value, cleaned. A value that is too long as a whole is kept as cut text. */
export function cleanJson(value: unknown, max: number): Record<string, unknown> {
  const text = JSON.stringify(value, (_, inner: unknown) => (typeof inner === "string" ? clean(inner, max) : inner)) ?? "{}";
  if (text.length > max) return { cut: clean(text, max) };
  // Again on the way back: an object's keys are text too.
  const result: unknown = JSON.parse(text, (_, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).map(([key, item]) => [clean(key, max), item]))
      : inner);
  return result !== null && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : { value: result };
}

/**
 * Text from outside, for the model to read as data. Each line is one JSON value, so text in it cannot start a new
 * line. "<" is escaped, so no text can close the block. The fence is random for each run, so it cannot be known either.
 */
export function quote(fence: string, lines: string[]): string {
  return [`<data-${fence}>`, ...lines, `</data-${fence}>`].join("\n");
}

export const jsonLine = (value: unknown) =>
  JSON.stringify(value).replace(/[<\u0085\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
