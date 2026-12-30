import { expect, type Page } from "@playwright/test";
import { createLogSender } from "../../examples/send-logs/opspilot.mjs";
import { card, connect, incidents, main, openIntegrations, shot, test } from "../projects/browser";
import { expectUsable } from "../smoke/usable";

// Whole journeys, one after another, as in the other browser tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

const app = (page: Page) => card(page, "My shop");
const consent = (page: Page) => app(page).getByRole("form", { name: "AI use of My shop" });
const openNotice = (page: Page) => app(page).locator("summary", { hasText: "Turn on AI use" });
const investigation = (page: Page) => main(page).getByRole("region", { name: /^Investigation/ });
const toIntegrations = (page: Page) => page.getByRole("navigation").getByRole("link", { name: "Integrations" }).click();

async function toIncident(page: Page) {
  await page.goto("/incidents");
  await incidents(page).getByRole("link").click();
  await expect(investigation(page)).toBeVisible();
}

test("the owner reads the notice, agrees, investigates, and takes it back", async ({ page, newOwner, db, baseURL }, info) => {
  const me = await newOwner();
  await openIntegrations(page, me);
  const key = await connect(page, "My shop");
  await main(page).getByRole("button", { name: "I have copied the key" }).click();
  const logs = createLogSender({ service: "web", url: baseURL!, key });
  for (let n = 1; n <= 10; n++) logs.error(`Payment ${n} failed`);
  expect(await logs.close(10_000)).toBe(true);

  // Refused, and the way to change that.
  await toIncident(page);
  await expect(investigation(page)).toContainText("AI use is off for this project, so its logs are not sent to an AI provider.");
  await expect(investigation(page).getByRole("button")).toHaveCount(0);
  await expectUsable(page);
  await shot(page, info.project.name, "consent-1-refused");
  await investigation(page).getByRole("link", { name: "Turn on AI use in Integrations" }).click();

  // By keyboard. Without the tick, nothing is sent.
  await expect(app(page)).toContainText("Off. Nothing of this app is sent to an AI provider.");
  await openNotice(page).focus();
  await page.keyboard.press("Enter");
  for (const text of [
    "Who receives it: Google (Gemini API).", "log lines, changes, earlier incidents, matching passages of runbooks, and your questions",
    "Names, email addresses and other personal data are not, and an unusual secret can be missed.",
    "Google may use what it receives to improve its products, and people may read it.", "What was sent cannot be taken back.",
  ]) await expect(consent(page)).toContainText(text);
  const agree = consent(page).getByRole("checkbox", { name: "I have read this, and I agree that data of My shop is sent to Google (Gemini API)." });
  await expect(agree).not.toBeChecked();
  await expectUsable(page);
  await shot(page, info.project.name, "consent-2-notice");
  let sent = 0;
  page.on("request", (request) => void (request.method() === "PATCH" && sent++));
  await consent(page).getByRole("button", { name: "Turn on AI use" }).press("Enter");
  await expect(agree).toBeFocused();
  expect(sent).toBe(0);
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(app(page).getByRole("status").filter({ hasText: "AI use is on." })).toBeVisible();
  await expect(app(page)).toContainText("On. Investigations and questions send data to Google (Gemini API).");
  await expect(app(page).getByRole("heading", { name: "My shop" })).toBeFocused();
  await expectUsable(page);
  await shot(page, info.project.name, "consent-3-on");
  const history = async () => (await db.query(
    "select action from public.audit_events where workspace_id = $1 and action like 'ai_use%' order by id", [me.workspaceId])).rows.map(({ action }) => action);
  expect(await history()).toEqual(["ai_use_on:google"]);

  await toIncident(page);
  await investigation(page).getByRole("button", { name: "Start investigation" }).click();
  await expect(investigation(page).getByRole("heading", { level: 2 })).toHaveText(/Waiting for approval|Finished/, { timeout: 30_000 });
  await shot(page, info.project.name, "consent-4-investigated");

  // Off again, in one step.
  await toIntegrations(page);
  await consent(page).getByRole("button", { name: "Turn off AI use" }).press("Enter");
  await expect(app(page).getByRole("status").filter({ hasText: "AI use is off." })).toBeVisible();
  await expect(app(page)).toContainText("Off. Nothing of this app is sent to an AI provider.");
  await expect(app(page).getByRole("heading", { name: "My shop" })).toBeFocused();
  await expectUsable(page);
  await shot(page, info.project.name, "consent-5-off");
  expect(await history()).toEqual(["ai_use_on:google", "ai_use_off"]);
  await toIncident(page);
  // What was found stays, but nothing more can be asked.
  const questions = main(page).getByRole("region", { name: /^Questions/ });
  await expect(questions).toContainText("AI use is off for this project");
  await expect(questions.getByRole("link", { name: "Turn on AI use in Integrations" })).toBeVisible();
  await expectUsable(page);
  await shot(page, info.project.name, "consent-6-questions");
});

test("another provider needs a new consent, and an outdated notice is refused", async ({ page, newOwner, db }, info) => {
  const me = await newOwner();
  await db.query(
    `insert into public.projects (workspace_id, name, kind, log_retention_days, ai_allowed, ai_consent_provider)
     values ($1, 'My shop', 'real', 7, true, 'another')`, [me.workspaceId]);
  await openIntegrations(page, me);
  await expect(app(page)).toContainText("The AI provider has changed since you agreed. It is now Google (Gemini API).");
  await expect(app(page)).toContainText("Off. Nothing of this app is sent to an AI provider.");
  await openNotice(page).click();
  await expectUsable(page);
  await shot(page, info.project.name, "consent-7-ask-again");

  // As a page that was loaded before the change would do.
  await page.route("**/api/projects/*", (route) => route.continue({ postData: JSON.stringify({ aiAllowed: true, aiProvider: "another" }) }));
  await consent(page).getByRole("checkbox").check();
  await consent(page).getByRole("button", { name: "Turn on AI use" }).click();
  await expect(app(page).getByRole("alert").filter({ hasText: "The AI provider has changed since you opened this page." })).toBeVisible();
  await expect(app(page)).toContainText("Off. Nothing of this app is sent to an AI provider.");
  await expectUsable(page);
  await page.unroute("**/api/projects/*");

  await consent(page).getByRole("checkbox").check();
  await consent(page).getByRole("button", { name: "Turn on AI use" }).click();
  await expect(app(page)).toContainText("On. Investigations and questions send data to Google (Gemini API).");
  await expect(app(page)).not.toContainText("The AI provider has changed");
});
