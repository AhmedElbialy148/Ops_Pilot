import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";

const test = base.extend<object, { compiled: void; db: pg.Pool }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      const paths = ["/", "/overview", "/incidents/none", "/api/session/guest", "/api/runs/none", "/api/runs/none/events", "/api/incidents/none/report.md"];
      for (const path of paths) await fetch(new URL(path, baseURL));
      for (const path of ["/api/demo-shop/scenarios/none", "/api/incidents/none/runs"]) await fetch(new URL(path, baseURL), { method: "POST" });
      await provide();
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
  db: [
    async ({}, provide) => {
      const db = new pg.Pool({ connectionString: readLocalSettings()!.DATABASE_URL, max: 2 });
      await provide(db);
      await db.end();
    },
    { scope: "worker" },
  ],
});

// Whole journeys, one after another, as in the other browser tests.
test.describe.configure({ mode: "default", timeout: 60_000 });

const NOT_YET = "You can export a report once an investigation has saved its findings.";
const REPORT = "**/api/incidents/*/report.md";
const area = (page: Page) => page.getByRole("form", { name: "Export" });
const button = (page: Page) => area(page).getByRole("button", { name: "Export report" });
const note = (page: Page) => area(page).getByRole("status");
const problem = (page: Page) => area(page).getByRole("alert");
const heading = (page: Page) => page.getByRole("region", { name: /^Investigation/ }).getByRole("heading", { level: 2 });

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

async function openIncident(page: Page): Promise<string> {
  await enterDemo(page);
  const reply = await page.request.post("/api/demo-shop/scenarios/payment-service", { headers: { origin: new URL(page.url()).origin } });
  const { incident } = await reply.json();
  await page.goto(`/incidents/${incident.id}`);
  return incident.id;
}

/** The incident of the recorded example, which has findings from the start. */
async function openExample(page: Page) {
  await enterDemo(page);
  await page.getByRole("link", { name: "see a finished investigation" }).click();
  await expect(button(page)).toBeEnabled();
}

/** Counts the files that the browser saves. */
function downloadsOf(page: Page) {
  const names: string[] = [];
  page.on("download", (download) => names.push(download.suggestedFilename()));
  return names;
}

test("the report becomes available on the open page, and is exported by keyboard", async ({ page }, info) => {
  await openIncident(page);
  await expect(button(page)).toBeDisabled();
  await expect(button(page)).toHaveAccessibleDescription(NOT_YET);
  await expect(note(page)).toBeVisible();
  let requests = 0;
  page.on("request", (request) => void (request.url().endsWith("/report.md") && requests++));
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(note(page)).toHaveText(NOT_YET);
  expect(requests).toBe(0);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("unavailable.png"), fullPage: true });

  await page.getByRole("button", { name: "Start investigation" }).click();
  await expect(heading(page)).toHaveText(/Waiting for approval/, { timeout: 30_000 });
  await expect(button(page)).toBeEnabled({ timeout: 15_000 });
  await expect(note(page)).toHaveText("The report can be exported now.");
  await expectUsable(page);
  await button(page).focus();
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
  expect(download.suggestedFilename()).toBe("opspilot-incident-2.md");
  const report = await readFile(await download.path(), "utf8");
  expect(report).toMatch(/^# Incident 2: Repeated errors in payment-service\n/);
  expect(report).toContain("**Decision pending.**");
  await expect(note(page)).toHaveText("Exported as opspilot-incident-2.md");
  await expect(button(page)).toBeFocused();
  await page.screenshot({ path: info.outputPath("exported.png"), fullPage: true });
});

test("a double click saves one file", async ({ page }) => {
  await openExample(page);
  const files = downloadsOf(page);
  let requests = 0;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(REPORT, async (route) => {
    requests++;
    await held;
    await route.continue();
  });
  await button(page).dblclick();
  await expect(note(page)).toHaveText("Preparing the report…");
  await button(page).click({ force: true });
  release();
  await expect(note(page)).toHaveText("Exported as opspilot-incident-1.md");
  expect(requests).toBe(1);
  expect(files).toEqual(["opspilot-incident-1.md"]);
});

test("a failed export is a message, never a file, and can be tried again", async ({ page, db }) => {
  await openExample(page);
  const files = downloadsOf(page);
  const id = page.url().split("/").at(-1)!;
  await page.route(REPORT, (route) => route.abort());
  await button(page).click();
  await expect(problem(page)).toHaveText("OpsPilot did not answer. Check your connection and try again.");
  await expectUsable(page);
  // A page from something in between, such as a sign-in for the network.
  await page.unroute(REPORT);
  await page.route(REPORT, (route) => route.fulfill({ contentType: "text/html", body: "<h1>Sign in</h1>" }));
  await button(page).click();
  await expect(note(page)).toHaveText("");
  await expect(problem(page)).toHaveText("OpsPilot did not answer. Check your connection and try again.");
  await page.unroute(REPORT);
  await Promise.all([page.waitForEvent("download"), button(page).click()]);
  await expect(problem(page)).toHaveText("");
  expect(files.splice(0)).toHaveLength(1);

  const { rows: [{ workspace_id: workspace }] } = await db.query("select workspace_id from public.incidents where id = $1", [id]);
  await db.query("delete from public.findings where workspace_id = $1", [workspace]);
  await button(page).click();
  await expect(problem(page)).toContainText("There is no report yet.");
  await db.query("delete from public.incidents where id = $1", [id]);
  await button(page).click();
  await expect(problem(page)).toHaveText("Incident not found.");
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [workspace]);
  await button(page).click();
  await expect(problem(page)).toContainText("This demo has ended");
  await expect(problem(page).getByRole("link", { name: "Go to the start page" })).toBeVisible();
  expect(files).toEqual([]);
});
