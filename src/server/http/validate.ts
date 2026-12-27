import type { z } from "zod";
import { ProblemError } from "./problem";

export function parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.infer<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const errors = result.error.issues.flatMap((issue) => {
    const at = issue.path.join(".");
    // Unknown fields are reported by name so that client bugs are easy to find.
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({ field: at ? `${at}.${key}` : key, message: "This field is not accepted." }));
    }
    return [{ field: at, message: issue.message }];
  });
  throw new ProblemError("validation", "Check the highlighted fields.", { errors });
}

/** Reads a JSON body up to `maxBytes`, counting real bytes and not trusting Content-Length. */
export async function readJson(request: Request, maxBytes = 64 * 1024): Promise<unknown> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ProblemError("too_large", `Send at most ${maxBytes} bytes.`);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ProblemError("bad_request", "The body is not valid JSON.");
  }
}
