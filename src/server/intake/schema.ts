import "server-only";
import { z } from "zod";

/** Limits of the public contract in docs/API.md. */
export const MAX_LOGS = 500;
export const MAX_CHANGES = 50;
const MAX_ATTRIBUTE_BYTES = 4 * 1024;
const MAX_ATTRIBUTE_DEPTH = 20;

/** Postgres cannot store a zero character or half of a surrogate pair, so one would fail the whole batch. */
const storable = (text: string) => text.replace(/\0|\p{Surrogate}/gu, "\uFFFD");

const text = (max: number) => z.string().min(1).max(max).transform(storable);

/** Rewritten in UTC with milliseconds: Postgres refuses some valid offsets and very long fractions. */
const timestamp = z.iso
  .datetime({ offset: true, error: "Use an RFC 3339 time, such as 2026-12-27T09:13:58Z." })
  .transform((value) => new Date(value))
  // Also false for a date that JavaScript cannot read.
  .refine((date) => date.getTime() >= Date.UTC(2000) && date.getTime() < Date.UTC(2100), "The time is out of range.")
  .transform((date) => date.toISOString());

const fitsDepth = (value: unknown, levels: number): boolean =>
  value === null || typeof value !== "object" ||
  (levels > 0 && Object.values(value).every((inner) => fitsDepth(inner, levels - 1)));

const attributes = z
  .record(z.string(), z.unknown())
  // First, because the steps after it call themselves for each level and would run out of stack.
  .refine((value) => fitsDepth(value, MAX_ATTRIBUTE_DEPTH), {
    abort: true,
    error: `Attributes can be nested at most ${MAX_ATTRIBUTE_DEPTH} levels deep.`,
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= MAX_ATTRIBUTE_BYTES, "Attributes can hold at most 4 KB.")
  .transform((value) =>
    JSON.parse(JSON.stringify(value), (_, inner: unknown) => {
      if (typeof inner === "string") return storable(inner);
      if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return inner;
      return Object.fromEntries(Object.entries(inner).map(([key, item]) => [storable(key), item]));
    }) as Record<string, unknown>,
  );

const log = z.strictObject({
  timestamp,
  level: z.enum(["debug", "info", "warn", "error", "fatal"]),
  service: text(100),
  message: text(8_000),
  attributes: attributes.optional(),
});

const change = z.strictObject({
  timestamp,
  service: text(100),
  kind: z.enum(["deploy", "config", "migration", "other"]),
  reference: text(200),
  summary: text(2_000),
  url: z.url({ protocol: /^https$/, error: "Use an https address." }).max(2_000).transform(storable).optional(),
});

export const batchSchema = z.strictObject({
  batchId: text(100),
  logs: z.array(log).min(1).optional(),
  changes: z.array(change).min(1).optional(),
});

/** What each endpoint of a connected app accepts. */
export const senderSchemas = {
  logs: batchSchema.omit({ changes: true }).required({ logs: true }),
  changes: batchSchema.omit({ logs: true }).required({ changes: true }),
};

export type Batch = z.input<typeof batchSchema>;
export type LogInput = z.input<typeof log>;
export type ChangeInput = z.input<typeof change>;
