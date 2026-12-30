import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Findings } from "@/components/investigation/findings";
import type { Finding } from "@/server/runs/run";

const show = (...qualifiers: Finding["qualifier"][]) =>
  renderToStaticMarkup(createElement(Findings, {
    evidence: [],
    findings: qualifiers.map((qualifier, index) => ({
      id: String(index), position: index + 1, title: "A cause", component: "web", causeCategory: "code_defect", qualifier,
      explanation: "It failed.", nextCheck: "Look at the first error.", citations: [],
    })),
  }));

describe("the findings on the page", () => {
  it("say that the cause is not known when all of them are weak, and what to check", () => {
    for (const page of [show("weak"), show("weak", "weak")]) {
      expect(page).toContain("The cause is not known.");
      expect(page).toMatch(/Possible causes?/);
      expect(page).not.toContain("Likely cause");
      expect(page).toContain("Look at the first error.");
    }
  });

  it("name a likely cause when one of them is better", () => {
    for (const page of [show("plausible"), show("weak", "well_supported")]) {
      expect(page).toMatch(/Likely causes?/);
      expect(page).not.toContain("not known");
    }
  });
});
