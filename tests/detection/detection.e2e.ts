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
      for (const path of ["/", "/overview", "/demo-shop", "/incidents/none", "/api/session/guest"]) await fetch(new URL(path, baseURL));
      await fetch(new URL("/api/demo-shop/scenarios/none", baseURL), { method: "POST" });
      await provide();
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
});

async function openShop(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
  await page.getByRole("navigation").getByRole("link", { name: "Demo shop" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Demo shop" })).toBeVisible();
}

const part = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

async function expectUsable(page: Page) {
  // Contrast is measured on the finished state, not halfway through the fade.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test("breaking the payment service shows failing activity and one new incident", async ({ page }, info) => {
  await openShop(page);
  await expect(page.getByText("Simulated shop")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Everything works" })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("healthy.png"), fullPage: true });

  const payments = part(page, "Payments");
  await expect(payments.getByText("Working")).toBeVisible();
  await payments.getByRole("button", { name: "Break the payment service" }).focus();
  await page.keyboard.press("Enter");

  const status = payments.getByRole("status");
  await expect(status).toContainText("Incident #1 opened", { timeout: 10_000 });
  await expect(status).toContainText("payment-service");
  await expect(status).toContainText("Critical");
  await expect(status).toContainText("10 or more errors in 5 minutes");
  await expect(payments.getByText("Failing")).toBeVisible();
  await expect(payments.getByRole("listitem").filter({ hasText: "POST /payments failed" }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "1 of 5 parts failing" })).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("failing.png"), fullPage: true });

  // Already failing: more errors join the same incident, also after a reload.
  await page.reload();
  await expect(status).toContainText("Incident #1 is active");
  await payments.getByRole("button", { name: "Send more errors" }).click();
  await expect(status).toContainText("Incident #1 received more errors");
  await expect(page.getByRole("heading", { name: "1 of 5 parts failing" })).toBeVisible();

  // The incident it names is one click away.
  await status.getByRole("link", { name: "Incident #1" }).click();
  await expect(page).toHaveURL(/\/incidents\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name: "Repeated errors in payment-service" })).toBeVisible();
  await expect(page.getByText("Incidents / #1")).toBeVisible();
});

test("shows progress, and an error that can be retried", async ({ page }, info) => {
  await openShop(page);
  const signIn = part(page, "Sign-in");
  let release = () => {};
  let requests = 0;
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/demo-shop/scenarios/sign-in", async (route) => {
    requests++;
    await held;
    await route.fulfill({
      status: 429,
      contentType: "application/problem+json",
      body: JSON.stringify({ detail: "The shop was broken many times. Try again in 40 seconds." }),
    });
  });
  await signIn.getByRole("button", { name: "Break sign-in" }).click();
  await expect(signIn.getByRole("button", { name: "Sending logs…" })).toBeDisabled();
  await page.keyboard.press("Enter"); // Ignored: one request is already on its way.
  release();
  await expect(signIn.getByRole("alert")).toHaveText("The shop was broken many times. Try again in 40 seconds.");
  await expect(signIn.getByRole("button", { name: "Break sign-in" })).toBeFocused();
  expect(requests).toBe(1);
  await expect(signIn.getByText("Working")).toBeVisible();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("error.png"), fullPage: true });

  await page.unroute("**/api/demo-shop/scenarios/sign-in");
  await page.route("**/api/demo-shop/scenarios/sign-in", (route) => route.abort());
  await signIn.getByRole("button", { name: "Break sign-in" }).click();
  await expect(signIn.getByRole("alert")).toHaveText(/Check your connection/);

  await page.unroute("**/api/demo-shop/scenarios/sign-in");
  await signIn.getByRole("button", { name: "Break sign-in" }).click();
  await expect(signIn.getByRole("status")).toContainText("Incident #1 opened");
  await expect(signIn.getByRole("alert")).toHaveCount(0);
});

test("a part works again once its incident is closed elsewhere", async ({ page }) => {
  await openShop(page);
  const payments = part(page, "Payments");
  await payments.getByRole("button", { name: "Break the payment service" }).click();
  const link = payments.getByRole("status").getByRole("link", { name: "Incident #1" });
  const id = (await link.getAttribute("href"))!.split("/").at(-1);
  const closed = await page.request.patch("/api/incidents/" + id, {
    headers: { origin: new URL(page.url()).origin }, data: { expectedStatus: "open", status: "closed" },
  });
  expect(closed.status()).toBe(200);
  await part(page, "Sign-in").getByRole("button", { name: "Break sign-in" }).click();
  await expect(page.getByRole("heading", { name: "1 of 5 parts failing" })).toBeVisible();
  await expect(payments.getByText("Working")).toBeVisible();
  await expect(link).toHaveCount(0);
});

test("a demo that ends while the shop is open leads back to the start", async ({ page }) => {
  await openShop(page);
  await page.context().clearCookies();
  const payments = part(page, "Payments");
  await payments.getByRole("button", { name: "Break the payment service" }).click();
  await payments.getByRole("alert").getByRole("link", { name: "Go to the start page" }).click();
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  await page.goto("/demo-shop");
  await expect(page).toHaveURL("/");
});
