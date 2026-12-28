import "server-only";
import { createHash } from "node:crypto";

/** What a person decides about: the exact text of the ticket. */
export type Payload = { title: string; body: string };

/** Ties a decision to the text that was shown. As a list, so that no other pair of texts gives the same input. */
export const payloadHash = ({ title, body }: Payload) =>
  `sha256:${createHash("sha256").update(JSON.stringify([title, body])).digest("hex")}`;
