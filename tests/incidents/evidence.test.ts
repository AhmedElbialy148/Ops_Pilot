import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Changes, Logs } from "@/components/incidents/evidence";

it("says so when logs and changes cannot load, and does not fail the page", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const evidence = Promise.reject(new Error("host=db.internal"));
  expect(renderToStaticMarkup(await Logs({ service: "checkout", evidence }))).toContain("The logs could not load.");
  expect(renderToStaticMarkup(await Changes({ evidence }))).toContain("The changes could not load.");
  expect(log.mock.calls.flat().join()).not.toContain("db.internal");
});
