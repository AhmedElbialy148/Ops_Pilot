import { expect, it } from "vitest";
import { describeLeft } from "@/components/shell/time-left";

it.each([
  [24 * 3_600_000 - 1, "23 h 59 min"], [3_600_000, "1 h 0 min"], [3_599_999, "59 min"], [60_000, "1 min"], [59_999, "less than a minute"], [0, "less than a minute"],
])("%i ms are %s", (ms, text) => expect(describeLeft(ms)).toBe(text));
