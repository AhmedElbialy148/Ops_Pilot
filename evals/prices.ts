/** US dollars for a million tokens on the paid tier, with reasoning counted as output. Copied by hand: check before relying on it. */
export const PRICE_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing";
export const PRICES_READ = "2026-12-30";

export type Price = { model: string; from: string; input: number; output: number };

const PRICES: Price[] = [
  { model: "gemini-3.5-flash-lite", from: "2026-12-30", input: 0.3, output: 2.5 },
  { model: "gemini-3.6-flash", from: "2026-12-30", input: 0.75, output: 3.75 },
  { model: "gemini-3.6-flash", from: "2027-01-01", input: 1.5, output: 7.5 },
  { model: "gemini-3.8-flash", from: "2026-12-30", input: 0.75, output: 3.75 },
  { model: "gemini-3.8-flash", from: "2027-01-01", input: 1.5, output: 7.5 },
];

/** The price on `day`, such as 2027-01-15. Null for a model that is not in the table. */
export const priceOf = (model: string, day: string): Price | null =>
  PRICES.filter((price) => price.model === model && price.from <= day).at(-1) ?? null;

export const costOf = (tokens: { input: number; output: number }, price: Price): number =>
  (tokens.input * price.input + tokens.output * price.output) / 1_000_000;
