/** Vercel refuses requests above 4.5 MB. The bucket has the same limit. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** In one workspace. With MAX_PASSAGES it keeps the search fast (ADR-003) and the database small. */
export const MAX_DOCUMENTS = 25;
export const MAX_PASSAGES = 200;
export const MAX_PAGES = 200;

const LENGTH = `at most ${MAX_PAGES} pages, and about 300,000 characters`;

/** Why a document failed. `again` is false when the same file can only fail again. */
export const FAILURES = {
  no_text: { again: false, text: "No readable text was found. A scanned PDF holds pictures of text, which OpsPilot cannot read." },
  password: { again: false, text: "This PDF is protected with a password. Remove the password, then upload it again." },
  damaged: { again: false, text: "This PDF could not be read. It may be damaged." },
  too_long: { again: false, text: `This document is too long: ${LENGTH}. Many short sections count as more. Split it into smaller files.` },
  too_complex: { again: true, text: "Reading this PDF took too much time or memory. Try again, or save a simpler copy of it and upload that." },
  file_missing: { again: false, text: "The file did not arrive. Delete this entry, then upload the file again." },
  rate_limited: { again: true, text: "Google's limit for embeddings is reached. Try again in a few minutes. If it is the limit of the day, try again tomorrow." },
  no_key: { again: true, text: "The Google AI key is not set, so the text could not be prepared for search. Set GOOGLE_API_KEY, then try again." },
  provider: { again: true, text: "Google did not prepare the text for search. Try again in a few minutes." },
  stalled: { again: true, text: "Processing stopped before it was finished. Try again." },
  internal: { again: true, text: "Something went wrong while processing. Try again." },
} as const satisfies Record<string, { again: boolean; text: string }>;

export type FailureCode = keyof typeof FAILURES;

export class DocumentFailure extends Error {
  override name = "DocumentFailure";
  constructor(readonly code: FailureCode) {
    super(`Document failed: ${code}`);
  }
}
