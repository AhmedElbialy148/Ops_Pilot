import { randomInt } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";

const test = base.extend<object, { compiled: void }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      for (const path of ["/", "/overview", "/knowledge", "/api/session/guest"]) await fetch(new URL(path, baseURL));
      await provide();
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
});
test.describe.configure({ mode: "default", timeout: 60_000 });

const library = (page: Page) => page.getByRole("list", { name: "Library documents" }).getByRole("listitem");

async function openKnowledge(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
  await page.getByRole("navigation").getByRole("link", { name: "Knowledge" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Knowledge" })).toBeVisible();
  await expect(library(page).first()).toBeVisible();
}

async function expectUsable(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

const field = (page: Page) => page.getByRole("searchbox", { name: "Search runbooks and past incidents" });
const results = (page: Page) => page.getByRole("list", { name: "Matching passages" }).getByRole("listitem");
const announced = (page: Page) => page.getByRole("region", { name: "Results" }).getByRole("status");
const notice = (page: Page) => page.getByText("Search by meaning is not available.");

test("a guest finds a runbook by keyboard, by meaning, without any AI key", async ({ page }, info) => {
  await openKnowledge(page);
  await expect(page.getByRole("navigation").getByRole("link", { name: "Knowledge" })).toHaveAttribute("aria-current", "page");
  expect(await library(page).count()).toBeGreaterThanOrEqual(8);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("knowledge.png"), fullPage: true });

  await field(page).focus();
  await page.keyboard.type("The program eats more and more RAM until it dies");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/knowledge\?q=The\+program/);
  await expect(announced(page)).toHaveText(/^\d+ passages, best match first$/);
  await expect(notice(page)).toHaveCount(0);
  await expect(results(page).filter({ hasText: "Too much memory · Shared library" })).toHaveCount(1);
  await expect(field(page)).toBeFocused();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("knowledge-results.png"), fullPage: true });

  // The address holds the search.
  await page.reload();
  await expect(field(page)).toHaveValue("The program eats more and more RAM until it dies");
  await expect(results(page).first()).toBeVisible();

  await page.getByRole("link", { name: "Clear search" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/knowledge");
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).toBeFocused();
  await expect(results(page)).toHaveCount(0);
  await page.goBack();
  await expect(field(page)).toHaveValue("The program eats more and more RAM until it dies");
  await expect(results(page).first()).toBeVisible();
});

test("keyword results come with a notice when meaning is not available", async ({ page }, info) => {
  await openKnowledge(page);
  // Not recorded, so it stands for a failed AI call.
  await field(page).fill("ENOTFOUND in the resolver");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(announced(page)).toContainText("Search by meaning is not available. Only your words were compared.");
  await expect(results(page).filter({ hasText: "What the error codes mean" })).toHaveCount(1);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("knowledge-degraded.png"), fullPage: true });
});

test("a search without a match says so, and an invalid address is explained", async ({ page }, info) => {
  await openKnowledge(page);
  await field(page).fill("chocolate cake recipe");
  await page.keyboard.press("Enter");
  await expect(announced(page)).toHaveText("No passages match.");
  await expect(page.getByText("Try other words, or look through the library below.")).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("knowledge-no-match.png"), fullPage: true });

  await page.goto(`/knowledge?q=${"x".repeat(201)}&utm_source=mail`);
  await expect(announced(page)).toHaveText("Enter 1 to 200 characters.");
  await expectUsable(page);
  await page.getByRole("link", { name: "Clear search" }).click();
  await expect(page).toHaveURL("/knowledge");
});

test("examples search, and a library document opens by keyboard", async ({ page }) => {
  await openKnowledge(page);
  const document = library(page).filter({ hasText: "Failed TLS connections" });
  await expect(document.getByRole("heading", { name: "Possible reasons" })).toBeHidden();
  await document.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(document.getByRole("heading", { name: "Possible reasons" })).toBeVisible();
  await expectUsable(page);

  await page.getByRole("link", { name: "pool-size" }).click();
  await expect(field(page)).toHaveValue("pool-size");
  await expect(results(page).first()).toContainText("Choose a pool-size");
  await expect(notice(page)).toHaveCount(0);
});
