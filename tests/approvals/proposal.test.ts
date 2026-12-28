import { describe, expect, it } from "vitest";
import { payloadHash } from "@/server/approvals/payload";
import { composeTicket, plainDraft, readDraft, worthATicket } from "@/server/agent/proposal";
import type { Evidence, PlacedFinding } from "@/server/agent/store";

const item = (label: string, snapshot: string, at: string | null = "2026-12-28T14:05:09.123Z"): Evidence =>
  ({ id: label, label, kind: "log", source: label, locator: "payment-service / info", snapshot, at });
const EVIDENCE = [item("L1", "total=4 idle=0\n waiting=37"), item("L2", "fine"), item("L3", "Not cited"), item("R1", "Pools", null)];
const found: PlacedFinding = {
  position: 1, title: "The pool is too small", component: "payment-service", causeCategory: "wrong_configuration", qualifier: "well_supported",
  explanation: "Requests wait.", supporting: ["L1"], contradicting: ["L2"], nextCheck: "Restore the pool size.",
};
const INCIDENT = { number: 4, title: "Repeated errors in payment-service" };
const known = new Set(["L1", "L2", "R1"]);
const reply = (draft: object) => JSON.stringify(draft);

it("adds the evidence and the incident to what the model wrote", () => {
  const draft = readDraft(reply({ title: "Restore the pool [L1]", body: "Requests wait [L1].\n\nSee the runbook [R1]." }), known)!;
  expect(composeTicket(draft, found, EVIDENCE, INCIDENT)).toEqual({
    title: "Restore the pool",
    body: [
      "Requests wait [L1].\n\nSee the runbook [R1].",
      "Evidence:\n- L1: payment-service / info, 2026-12-28 14:05:09 UTC: total=4 idle=0 waiting=37\n" +
        "- L2 (speaks against it): payment-service / info, 2026-12-28 14:05:09 UTC: fine\n- R1: payment-service / info: Pools",
      "Incident #4: Repeated errors in payment-service",
    ].join("\n\n"),
  });
});

it.each([
  ["an unknown label", reply({ title: "Fix", body: "Shown by [L99]." })], ["a label that no finding cites", reply({ title: "Fix", body: "Shown by [L1, L3]." })],
  ["no body", reply({ title: "Fix" })], ["an empty title", reply({ title: " ", body: "x" })], ["no JSON", "Fix it"], ["a list", "[]"],
])("does not use a draft with %s", (_, text) => {
  expect(readDraft(text, known)).toBeNull();
});

it("has a plain text for when the model has none", () => {
  expect(plainDraft(found)).toEqual({
    title: "Fix: The pool is too small", body: "Likely cause: The pool is too small\n\nRequests wait.\n\nDo first: Restore the pool size.",
  });
  expect(plainDraft({ ...found, title: "x".repeat(200) }).title).toHaveLength(200);
});

it("masks secrets, and stays within what the table allows", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz";
  const many = Array.from({ length: 24 }, (_, n) => item(`L${n + 1}`, "y".repeat(5_000)));
  const { title, body } = composeTicket(
    { title: `Use ${token}\nnow`, body: `password=hunter22 ${"z".repeat(4_000)}` },
    { ...found, supporting: many.slice(0, 12).map(({ label }) => label), contradicting: many.slice(12).map(({ label }) => label) }, many,
    { number: 1, title: `Errors ${token}` });
  expect(title).toBe("Use [masked] now");
  expect(body).toContain("password=[masked]");
  expect(body).not.toContain(token);
  expect(body.length).toBeLessThanOrEqual(20_000);
  expect(body).toContain("Incident #1");
});

describe("a finding", () => {
  it("is worth a ticket unless it is weak", () => {
    const weak = { ...found, qualifier: "weak" as const };
    const plausible = { ...found, position: 2, qualifier: "plausible" as const };
    expect(worthATicket([weak])).toBeUndefined();
    expect(worthATicket([])).toBeUndefined();
    expect(worthATicket([weak, plausible, found])).toBe(plausible);
  });
});

it("gives every pair of texts a hash of its own", () => {
  expect(payloadHash({ title: "a", body: "b" })).toMatch(/^sha256:[0-9a-f]{64}$/);
  const all = [["a", "b"], ["ab", ""], ["", "ab"], ['a","b', ""], ["a", "b "], ["b", "a"]].map(([title, body]) => payloadHash({ title: title!, body: body! }));
  expect(new Set(all).size).toBe(all.length);
});
