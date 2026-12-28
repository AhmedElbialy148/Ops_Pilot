import "server-only";
import { z } from "zod";
import type { JsonSchema } from "@/server/ai/chat";
import type { Payload } from "@/server/approvals/payload";
import { maskText } from "@/server/intake/mask";
import { CITED, citedIn, readJson, text } from "./findings";
import type { Evidence, PlacedFinding } from "./store";
import { clean } from "./text";

const MAX_TITLE = 200;
const MAX_TEXT = 4_000;
/** Of the finished ticket. Its table allows no more. */
const MAX_BODY = 20_000;
/** Of one piece of evidence in the list. The whole copy is on the incident's page. */
const MAX_QUOTE = 300;

/** What the model writes. Its evidence list and the incident are added by code, so they are always right. */
const draftSchema = z.object({
  title: text(MAX_TITLE).describe("What has to be done, in one short sentence that starts with a verb."),
  body: text(MAX_TEXT).describe("What happens, the likely cause and what to do first, in plain text with labels such as [L3]."),
});
export type Draft = z.infer<typeof draftSchema>;

export const draftOutput = () => z.toJSONSchema(draftSchema, { io: "input" }) as JsonSchema;

/** The first finding that is good enough to act on. */
export const worthATicket = (findings: PlacedFinding[]): PlacedFinding | undefined =>
  findings.find(({ qualifier }) => qualifier !== "weak");

/** Null when the reply cannot be used, such as when it cites something that was never collected. */
export function readDraft(reply: string, known: ReadonlySet<string>): Draft | null {
  const parsed = draftSchema.safeParse(readJson(reply));
  if (!parsed.success) return null;
  const { title, body } = parsed.data;
  return citedIn(`${title} ${body}`).every((label) => known.has(label)) ? { title: title.replace(CITED, "").trim() || title, body } : null;
}

/** Without the model: the finding in its own words. */
export const plainDraft = ({ title, explanation, nextCheck }: PlacedFinding): Draft => ({
  title: clean(`Fix: ${title}`, MAX_TITLE), body: `Likely cause: ${title}\n\n${explanation}\n\nDo first: ${nextCheck}`,
});

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** The exact text that a person decides about. Secrets are masked once more, because a model wrote a part of it. */
export function composeTicket(
  draft: Draft, finding: PlacedFinding, evidence: Evidence[], incident: { number: number; title: string },
): Payload {
  const cited = new Set([...finding.supporting, ...finding.contradicting, ...citedIn(draft.body)]);
  const lines = evidence.filter(({ label }) => cited.has(label)).map(({ label, locator, at, snapshot }) =>
    `- ${label}${finding.contradicting.includes(label) ? " (speaks against it)" : ""}: ${oneLine(locator)}` +
    `${at ? `, ${at.slice(0, 19).replace("T", " ")} UTC` : ""}: ${clean(oneLine(snapshot), MAX_QUOTE)}`);
  const body = [
    draft.body, ...(lines.length ? [`Evidence:\n${lines.join("\n")}`] : []), `Incident #${incident.number}: ${oneLine(incident.title)}`,
  ].join("\n\n");
  return { title: clean(maskText(oneLine(draft.title)), MAX_TITLE), body: clean(maskText(body), MAX_BODY) };
}

