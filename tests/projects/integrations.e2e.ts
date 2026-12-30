import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { createLogSender, sendChange } from "../../examples/send-logs/opspilot.mjs";
import { expectUsable } from "../smoke/usable";
import { card, connect, connectForm, incidents, main, openIntegrations, shot, shownKey, test } from "./browser";

// Whole journeys, one after another, as in the other browser tests.
test.describe.configure({ mode: "default", timeout: 90_000 });

test("the owner connects an app, and its errors open one incident under its name", async ({ page, newOwner, baseURL }, info) => {
  const me = await newOwner();
  await openIntegrations(page, me);
  await expect(main(page)).toContainText("An app that sends nothing looks healthy.");
  await expect(main(page)).toContainText("Incidents show only here in OpsPilot.");
  await expect(main(page)).toContainText("Names, email addresses and other personal data are not");
  await expect(main(page)).toContainText("No app is connected yet.");
  await expectUsable(page);
  await shot(page, info.project.name, "1-empty");

  // It suggests a week. Without any days nothing is created.
  await connectForm(page).getByLabel("Name of the app").fill("My shop");
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toHaveValue("7");
  await connectForm(page).getByLabel("Days to keep its logs").fill("");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toBeFocused();
  // OpsPilot's own answer, with what was typed still there.
  await connectForm(page).getByLabel("Name of the app").fill("Demo shop");
  await connectForm(page).getByLabel("Days to keep its logs").fill("14");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByRole("alert")).toHaveText("Another project already has this name.");
  await expect(connectForm(page).getByLabel("Name of the app")).toHaveValue("Demo shop");

  const key = await connect(page, "My shop");
  await main(page).getByText("Send a first log").click();
  await expectUsable(page);
  await shot(page, info.project.name, "2-key");
  // The key survives the refresh that adds the card.
  await expect(card(page, "My shop")).toBeVisible();
  expect(await shownKey(page)).toBe(key);
  await main(page).getByRole("button", { name: "I have copied the key" }).click();
  await expect(card(page, "My shop").getByRole("heading", { name: "My shop" })).toBeFocused();
  expect(await page.content()).not.toContain(key);
  await expect(card(page, "My shop")).toContainText("Nothing received yet");
  await expect(card(page, "My shop")).toContainText(`${key.slice(0, 12)}…`);
  await expect(card(page, "My shop")).toContainText("Off. Nothing of this app is sent to an AI provider.");
  await expectUsable(page);
  await shot(page, info.project.name, "3-waiting");

  // The real client from examples/send-logs, against the running app.
  const problems: string[] = [];
  const settings = { url: baseURL!, key, onProblem: (problem: string) => problems.push(problem) };
  expect(await sendChange({ ...settings, service: "web", kind: "deploy", reference: "1.4.2", summary: "Lower the pool size" })).toBe(true);
  const logs = createLogSender({ service: "web", ...settings });
  for (let n = 1; n <= 10; n++) logs.error(`Payment ${n} failed`, { orderId: n });
  expect(await logs.close(10_000)).toBe(true);
  expect(problems).toEqual([]);

  await card(page, "My shop").getByRole("button", { name: "Check again" }).click();
  await expect(card(page, "My shop")).toContainText(/Last log received\s*\d+ \w{3} \d{4}, \d\d:\d\d UTC/);
  await expect(card(page, "My shop")).toContainText("10 logs, 10 errors, 1 change");
  await expect(card(page, "My shop")).toContainText("1 active");
  await expect(card(page, "My shop").getByText("Connected", { exact: true })).toBeVisible();
  await expectUsable(page);
  await shot(page, info.project.name, "4-receiving");

  await card(page, "My shop").getByRole("link", { name: "Show incidents of My shop" }).click();
  await expect(incidents(page)).toHaveCount(1);
  await expect(incidents(page)).toContainText(/Repeated errors in web.*#1 · My shop · web/s);
  await expect(page.getByLabel("App")).toHaveValue(/^[0-9a-f-]{36}$/);
  await expectUsable(page);
  await shot(page, info.project.name, "5-queue");
  await page.getByLabel("App").selectOption("Demo shop");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(main(page).getByRole("status")).toHaveText("No incidents match.");
  await page.getByRole("link", { name: "Reset filters" }).click();
  await incidents(page).getByRole("link").click();
  await expect(main(page).getByText("My shop · web")).toBeVisible();
  await expect(main(page).getByRole("region", { name: "Log lines" })).toContainText("Payment 10 failed");
  await expect(main(page).getByRole("region", { name: "Recent changes" })).toContainText("Lower the pool size");
  // Refused, with a link to where it can be turned on.
  await expect(main(page).getByRole("region", { name: "Investigation" })).toContainText("AI use is off for this project");
  await expect(main(page).getByRole("link", { name: "Turn on AI use in Integrations" })).toBeVisible();
  await expect(main(page).getByRole("button", { name: "Start investigation" })).toHaveCount(0);
  await expectUsable(page);

  await page.goto("/overview");
  await expect(main(page).getByRole("list", { name: "Incidents needing attention" })).toContainText("My shop");
  await expect(main(page).getByRole("region", { name: "Recent activity" })).toContainText("My shop · web");
  await expectUsable(page);
});

test("by keyboard: settings, a new key, no key, and deletion", async ({ page, newOwner, baseURL }, info) => {
  await openIntegrations(page, await newOwner());
  const first = await connect(page, "My shop", "14");
  await page.keyboard.press("Tab");
  await main(page).getByRole("button", { name: "I have copied the key" }).press("Enter");
  const app = card(page, "My shop");
  const send = async (key: string) => (await fetch(`${baseURL}/api/ingest/v1/logs`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ batchId: randomUUID(), logs: [{ timestamp: new Date().toISOString(), level: "info", service: "web", message: "Hello" }] }),
  })).status;
  expect(await send(first)).toBe(202);

  await app.getByText("Change settings").focus();
  await page.keyboard.press("Enter");
  const settings = app.getByRole("form", { name: "Settings of My shop" });
  await settings.getByLabel("Days to keep its logs").fill("3");
  await expect(settings).toContainText("Logs and changes older than 3 days will be deleted within about an hour. This cannot be undone.");
  await settings.getByLabel("Errors of one service").fill("1");
  await expectUsable(page);
  await shot(page, info.project.name, "6-settings");
  await settings.getByRole("button", { name: "Save and delete older logs" }).focus();
  await page.keyboard.press("Enter");
  await expect(settings.getByText("Saved.")).toBeVisible();
  await expect(app).toContainText(/Opens an incident at\s*1 error in 5 minutes/);
  await expect(app).toContainText(/Logs are kept for\s*3 days/);

  await app.getByText("Replace or revoke the key").focus();
  await page.keyboard.press("Enter");
  await expect(app).toContainText("The current key stops working at once either way.");
  await app.getByRole("button", { name: "Replace the key" }).focus();
  await page.keyboard.press("Enter");
  await expect(app.getByRole("heading", { name: "Key for My shop" })).toBeFocused();
  const second = await shownKey(page);
  expect(second).not.toBe(first);
  expect([await send(first), await send(second)]).toEqual([401, 202]);
  await expectUsable(page);
  await shot(page, info.project.name, "7-replaced");
  await app.getByRole("button", { name: "I have copied the key" }).press("Enter");
  await app.getByRole("button", { name: "Revoke without a new one" }).press("Enter");
  await expect(app.getByText("The key was revoked. It no longer works.")).toBeVisible();
  await expect(app.getByText("No key", { exact: true })).toBeVisible();
  expect(await send(second)).toBe(401);

  await app.getByText("Delete", { exact: true }).focus();
  await page.keyboard.press("Enter");
  await app.getByLabel("Type My shop to confirm").fill("my shop");
  await app.getByRole("button", { name: "Delete project" }).press("Enter");
  await expect(app.getByRole("alert").filter({ hasText: "This is not the project's name." })).toBeVisible();
  await expectUsable(page);
  await shot(page, info.project.name, "8-delete");
  await app.getByLabel("Type My shop to confirm").fill("My shop");
  await page.keyboard.press("Enter");
  await expect(app).toHaveCount(0);
  await expect(main(page).getByRole("heading", { name: "Connected apps" })).toBeFocused();
  await expect(main(page)).toContainText("No app is connected yet.");
});

test("limits are visible, and a very long name fits", async ({ page, newOwner, db }, info) => {
  const me = await newOwner();
  const name = `${"W".repeat(60)} <b>&amp;</b> ${"\u6F22".repeat(20)}`;
  const { rows: [{ id }] } = await db.query(
    `insert into public.projects (workspace_id, name, kind, log_retention_days, last_log_at) values ($1, $2, 'real', 7, now()) returning id`, [me.workspaceId, name]);
  await db.query("insert into public.intake_days (workspace_id, project_id, day, logs, bytes) values ($1, $2, (now() at time zone 'utc')::date, 45000, 190000000)", [me.workspaceId, id]);
  await openIntegrations(page, me);
  await expect(card(page, name)).toContainText("45,000 of 50,000 logs received today.");
  await expect(card(page, name)).toContainText("use about 181 MB of 200 MB");
  await db.query("insert into public.intake_minutes (workspace_id, project_id, started_at, requests, refused_at, refusal) values ($1, $2, now(), 61, now(), 'minute')", [me.workspaceId, id]);
  await page.reload();
  await expect(card(page, name)).toContainText("more than 60 requests in a minute, and some were refused");
  await expectUsable(page);
  await shot(page, info.project.name, "9-limits");
});

test("a lost connection keeps what was typed", async ({ page, newOwner }) => {
  await openIntegrations(page, await newOwner());
  await page.route("**/api/projects", (route) => route.abort());
  await connectForm(page).getByLabel("Name of the app").fill("My shop");
  await connectForm(page).getByLabel("Days to keep its logs").fill("9");
  await connectForm(page).getByRole("button", { name: "Create project and key" }).click();
  await expect(connectForm(page).getByRole("alert")).toContainText("OpsPilot did not answer");
  await expect(connectForm(page).getByLabel("Days to keep its logs")).toHaveValue("9");
  await expectUsable(page);
});

test("a guest gets an explanation, and no filter with a single choice", async ({ page }, info) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
  await page.goto("/integrations");
  await expect(main(page)).toContainText("Only the owner can connect real apps");
  await expect(main(page).getByRole("form")).toHaveCount(0);
  await expectUsable(page);
  await shot(page, info.project.name, "10-guest");
  await page.goto("/incidents");
  await expect(incidents(page)).toContainText("Demo shop");
  await expect(page.getByLabel("App")).toHaveCount(0);
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  await page.goto("/integrations");
  await expect(page).toHaveURL("/");
});
