import { randomInt, randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";
import { expectUsable } from "../smoke/usable";
import { seedTickets, storedBoard } from "./seed";

const newAddress = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

const test = base.extend<object, { compiled: void; db: pg.Pool }>({
  // A visitor address per test, so the hourly guest limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": newAddress() });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      const { baseURL } = worker.project.use;
      for (const path of ["/", "/overview", "/incidents/none", "/approvals", "/tickets", "/tickets/none", "/api/session/guest", "/api/tickets"]) await fetch(new URL(path, baseURL));
      await fetch(new URL("/api/tickets/none", baseURL), { method: "PATCH" });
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
test.describe.configure({ mode: "default", timeout: 90_000 });

type Statuses = Parameters<typeof seedTickets>[2];

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

async function workspaceOf(page: Page, db: pg.Pool): Promise<string> {
  const cookies = (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));
  const value = cookies.sort((a, b) => a.name.localeCompare(b.name)).map((cookie) => cookie.value).join("");
  const { user } = JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString());
  return (await db.query("select workspace_id from public.memberships where user_id = $1", [user.id])).rows[0].workspace_id;
}

/** A new demo with tickets #1, #2 and so on in these columns. */
async function withTickets(page: Page, db: pg.Pool, statuses: Statuses, path = "/tickets?view=board") {
  await enterDemo(page);
  const workspaceId = await workspaceOf(page, db);
  const tickets = await seedTickets(db, workspaceId, statuses);
  await page.goto(path);
  return { workspaceId, tickets, stored: () => storedBoard(db, workspaceId) };
}

const origin = (page: Page) => ({ origin: new URL(page.url()).origin });
/** What someone else in the same workspace would do. */
const elsewhere = (page: Page, id: string, data: object) => page.request.patch(`/api/tickets/${id}`, { headers: origin(page), data });

const main = (page: Page) => page.getByRole("main");
const nav = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name });
const view = (page: Page, name: "Table" | "Board") => main(page).getByRole("group", { name: "View" }).getByRole("link", { name });
const cards = (page: Page, column: string) => main(page).getByRole("list", { name: column, exact: true }).locator("[data-card]");
const card = (page: Page, number: number) => main(page).locator("[data-card]").filter({ hasText: new RegExp(`^#${number} `) });
const handle = (page: Page, number: number) => page.getByRole("button", { name: `Drag ticket #${number}`, exact: true });
const move = (page: Page, number: number) => page.getByRole("button", { name: `Move ticket #${number}`, exact: true });
const said = (page: Page) => main(page).getByRole("status").first();
const row = (page: Page, number: number) => page.getByRole("table", { name: "Tickets" }).getByRole("row").filter({ hasText: new RegExp(`^#${number}`) });

/** The numbers in the three columns, as the page shows them. */
async function shown(page: Page) {
  const numbers = async (name: string) => (await cards(page, name).locator("p:first-child > span").allInnerTexts()).map((text) => Number(text.slice(1)));
  return { open: await numbers("Open"), in_progress: await numbers("In progress"), done: await numbers("Done") };
}

/** Drags with the mouse. Near the edge of the window the page scrolls along, which narrow screens need. */
async function drag(page: Page, number: number, column: string) {
  const height = page.viewportSize()!.height;
  await handle(page, number).scrollIntoViewIfNeeded();
  const box = (await handle(page, number).boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y + 30, { steps: 3 });
  const goal = main(page).getByRole("region", { name: new RegExp(`^${column}`) });
  const at = async () => (await goal.boundingBox())!;
  const scrolled = () => page.evaluate(() => window.scrollY);
  if ((await at()).y + (await at()).height > height) {
    await page.mouse.move(box.x + 20, height - 20);
    // It stops at the end of the board.
    let last = -1;
    await expect.poll(async () => last === (last = await scrolled()), { intervals: [150] }).toBe(true);
  }
  const { x, y, width, height: tall } = await at();
  await page.mouse.move(x + width / 2, y + tall - 6, { steps: 3 });
  await page.mouse.up();
}

test("a dragged card is in its new column in both views, also after a reload", async ({ page, db }, info) => {
  const { stored } = await withTickets(page, db, ["open", "open", "open", "in_progress", "done"]);
  await expect(page).toHaveTitle("Tickets · OpsPilot");
  await expect(nav(page, "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(main(page).getByRole("heading", { level: 3 })).toHaveText([/Open\s*3/, /In progress\s*1/, /Done\s*1/]);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("board.png"), fullPage: true });

  await drag(page, 1, "Done");
  expect(await shown(page)).toEqual({ open: [2, 3], in_progress: [4], done: [5, 1] });
  await expect(main(page).getByRole("heading", { level: 3 })).toHaveText([/Open\s*2/, /In progress\s*1/, /Done\s*2/]);
  await expect(handle(page, 1)).toBeFocused();
  // At once: the switch waits until the move is saved.
  await view(page, "Table").click();
  await expect(page).toHaveURL("/tickets?view=table");
  await expect(row(page, 1)).toContainText("Done");
  expect(await stored()).toEqual({ open: [2, 3], in_progress: [4], done: [5, 1] });
  await expect(main(page).getByRole("status")).toHaveText("5 tickets, newest first");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("table.png"), fullPage: true });
  await page.reload();
  await expect(row(page, 1)).toContainText("Done");

  await view(page, "Board").click();
  await expect(page).toHaveURL("/tickets?view=board");
  await expect(view(page, "Board")).toBeFocused();
  await expect(cards(page, "Done")).toHaveCount(2);
  await page.reload();
  await expect(cards(page, "Done")).toHaveCount(2);
  expect(await shown(page)).toEqual({ open: [2, 3], in_progress: [4], done: [5, 1] });
  // A click is not a drag.
  await card(page, 1).getByRole("link", { name: "Ticket 1" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Ticket 1" })).toBeVisible();
});

test("a drag can be cancelled, and ends nowhere outside the columns", async ({ page, db }) => {
  await withTickets(page, db, ["open", "done"]);
  let requests = 0;
  page.on("request", (request) => request.method() === "PATCH" && requests++);
  for (const cancel of [true, false]) {
    await handle(page, 1).scrollIntoViewIfNeeded();
    const box = (await handle(page, 1).boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 60, { steps: 4 });
    await expect(card(page, 1)).toHaveAttribute("data-held", "true");
    if (cancel) await page.keyboard.press("Escape");
    else await page.mouse.move(2, 200);
    await page.mouse.up();
    await expect(card(page, 1)).not.toHaveAttribute("data-held");
    expect(await shown(page)).toEqual({ open: [1], in_progress: [], done: [2] });
  }
  expect(requests).toBe(0);
});

test("a finger drags by the handle, and scrolls the page everywhere else", async ({ browser, db }, info) => {
  const { baseURL, viewport } = info.project.use;
  const context = await browser.newContext({ baseURL, viewport, hasTouch: true, extraHTTPHeaders: { "x-forwarded-for": newAddress() } });
  const page = await context.newPage();
  await withTickets(page, db, ["open", "open", "open", "open", "open", "open"]);
  const touch = await context.newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const swipe = async (x: number, y: number, by: number) => {
    await send("touchStart", x, y);
    for (let step = 1; step <= 10; step++) await send("touchMove", x, y + (by * step) / 10);
    await send("touchEnd");
  };

  const text = (await card(page, 3).locator("p").nth(1).boundingBox())!;
  await swipe(text.x + 20, text.y + 5, -250);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  expect((await shown(page)).open).toEqual([1, 2, 3, 4, 5, 6]);

  await handle(page, 2).scrollIntoViewIfNeeded();
  const [grip, next] = [(await handle(page, 2).boundingBox())!, (await card(page, 3).boundingBox())!];
  const before = await page.evaluate(() => window.scrollY);
  await swipe(grip.x + 15, grip.y + 15, next.y + next.height * 0.75 - grip.y - 15);
  await expect.poll(async () => (await shown(page)).open).toEqual([1, 3, 2, 4, 5, 6]);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThan(30);
  await context.close();
});

test("the arrow keys move a card, and each step is announced", async ({ page, db }) => {
  const { stored } = await withTickets(page, db, ["open", "open", "done"]);
  await expect(handle(page, 1)).toHaveAccessibleDescription(/Press Space or Enter to pick the ticket up/);
  await card(page, 1).getByRole("link", { name: "Ticket 1" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(handle(page, 1)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(said(page)).toHaveText("Picked up ticket #1. Open, place 1 of 2. Arrow keys choose a place, Space drops it, Escape cancels.");
  await expect(handle(page, 1)).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ArrowDown");
  await expect(said(page)).toHaveText("Open, place 2 of 2.");
  await expectUsable(page);
  await page.keyboard.press("Escape");
  await expect(said(page)).toHaveText("Cancelled. The ticket stays where it was.");
  expect(await shown(page)).toEqual({ open: [1, 2], in_progress: [], done: [3] });

  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  await expect(said(page)).toHaveText("In progress, place 1 of 1.");
  await page.keyboard.press("ArrowRight");
  await expect(said(page)).toHaveText("Done, place 1 of 2.");
  await page.keyboard.press("Space");
  await expect(said(page)).toHaveText("Ticket #1 is now in Done, place 1 of 2.");
  await expect(handle(page, 1)).toBeFocused();
  await expect(handle(page, 1)).toHaveAttribute("aria-pressed", "false");
  expect(await shown(page)).toEqual({ open: [2], in_progress: [], done: [1, 3] });
  expect(await stored()).toEqual({ open: [2], in_progress: [], done: [1, 3] });
  // Dropped where it was.
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await expect(said(page)).toHaveText("Ticket #1 stays where it was.");
  // Leaving the handle cancels.
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  await expect(said(page)).toHaveText("Cancelled. The ticket stays where it was.");
  expect(await stored()).toEqual({ open: [2], in_progress: [], done: [1, 3] });
});

test("the Move menu offers every status, up and down", async ({ page, db }, info) => {
  const { stored } = await withTickets(page, db, ["open", "open", "open", "done"]);
  const menu = main(page).getByRole("group", { name: "Move ticket #1 to" });
  const option = (name: string) => menu.getByRole("button", { name, exact: true });
  await move(page, 1).focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("button")).toHaveText(["Open", "In progress", "Done", "Up", "Down"]);
  await expect(option("Open")).toHaveAttribute("aria-disabled", "true");
  await expect(option("Up")).toHaveAttribute("aria-disabled", "true");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("menu.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(move(page, 1)).toBeFocused();

  // Quickly, twice: the menu stays, and so does the focus.
  await move(page, 1).click();
  await option("Down").click();
  await option("Down").click();
  expect((await shown(page)).open).toEqual([2, 3, 1]);
  await expect(option("Down")).toBeFocused();
  await expect(option("Down")).toHaveAttribute("aria-disabled", "true");
  await expect.poll(async () => (await stored()).open).toEqual([2, 3, 1]);
  await option("Up").click();
  await expect(said(page)).toHaveText("Ticket #1 is now in Open, place 2 of 3.");
  await option("In progress").click();
  await expect(menu).toHaveCount(0);
  await expect(move(page, 1)).toBeFocused();
  await expect(said(page)).toHaveText("Ticket #1 is now in In progress, place 1 of 1.");
  await move(page, 1).click();
  await option("Done").click();
  await expect(said(page)).toHaveText("Ticket #1 is now in Done, place 2 of 2.");
  expect(await stored()).toEqual({ open: [2, 3], in_progress: [], done: [4, 1] });
  expect(await shown(page)).toEqual(await stored());
});

/** Moves with the menu, which is the quickest way for a test. */
async function choose(page: Page, number: number, to: string) {
  await move(page, number).click();
  await main(page).getByRole("group", { name: `Move ticket #${number} to` }).getByRole("button", { name: to, exact: true }).click();
}

test("a move that cannot be saved puts back only that card, and can be tried again", async ({ page, db }, info) => {
  const { tickets, stored } = await withTickets(page, db, ["open", "open", "open"]);
  const failing = `**/api/tickets/${tickets[0]!.id}`;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(failing, async (route) => {
    await held;
    await route.abort();
  });
  await choose(page, 1, "Done");
  await choose(page, 2, "In progress");
  expect(await shown(page)).toEqual({ open: [3], in_progress: [2], done: [1] });
  await expect.poll(async () => (await stored()).in_progress).toEqual([2]);
  // The other view waits for the answer, and does not open when that is a failure.
  await view(page, "Table").click();
  await move(page, 2).focus();
  release();
  await expect(card(page, 1)).toContainText("OpsPilot did not answer, so it was put back.");
  await expect(said(page)).toContainText("Ticket #1: OpsPilot did not answer");
  await expect(page).toHaveURL("/tickets?view=board");
  expect(await shown(page)).toEqual({ open: [1, 3], in_progress: [2], done: [] });
  // The focus was on the other card and stays there.
  await expect(move(page, 2)).toBeFocused();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("failed.png"), fullPage: true });
  await page.unroute(failing);
  await card(page, 1).getByRole("button", { name: "Try again" }).click();
  await expect(said(page)).toHaveText("Ticket #1 is now in Done, place 1 of 1.");
  await expect(move(page, 1)).toBeFocused();
  await expect(card(page, 1).getByRole("button", { name: "Try again" })).toHaveCount(0);
  expect(await stored()).toEqual({ open: [3], in_progress: [2], done: [1] });
});

test("a card that is moved quickly several times ends in the last place", async ({ page, db }) => {
  const { tickets, stored } = await withTickets(page, db, ["open", "open"]);
  let waiting = 0, most = 0;
  await page.route(`**/api/tickets/${tickets[0]!.id}`, async (route) => {
    most = Math.max(most, ++waiting);
    await new Promise((done) => setTimeout(done, 400));
    waiting--;
    await route.continue();
  });
  for (const to of ["In progress", "Done", "Open", "In progress"]) await choose(page, 1, to);
  expect(await shown(page)).toEqual({ open: [2], in_progress: [1], done: [] });
  await expect(card(page, 1)).toContainText("Saving…");
  await expect(card(page, 1)).not.toContainText("Saving…");
  expect(most).toBe(1);
  expect(await shown(page)).toEqual({ open: [2], in_progress: [1], done: [] });
  expect(await stored()).toEqual({ open: [2], in_progress: [1], done: [] });
});

test("of two tabs that move the same card, the later one shows the stored place", async ({ page, db }, info) => {
  const { stored } = await withTickets(page, db, ["open", "open", "in_progress"]);
  const other = await page.context().newPage();
  await other.goto("/tickets?view=board");
  await choose(other, 1, "In progress");
  await expect(said(other)).toHaveText("Ticket #1 is now in In progress, place 2 of 2.");
  await choose(page, 1, "Done");
  await expect(card(page, 1)).toContainText("It was changed elsewhere, so it was not moved. This is its latest place: In progress, place 2 of 2.");
  expect(await shown(page)).toEqual({ open: [2], in_progress: [3, 1], done: [] });
  expect(await stored()).toEqual({ open: [2], in_progress: [3, 1], done: [] });
  await expect(move(page, 1)).toBeFocused();
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("conflict.png"), fullPage: true });
  // The message is in nobody's way.
  await view(page, "Table").click();
  await expect(row(page, 1)).toContainText("In progress");
  await view(page, "Board").click();
  // Now it has the latest copy, so the person can decide again.
  await choose(page, 1, "Done");
  await expect(said(page)).toHaveText("Ticket #1 is now in Done, place 1 of 1.");
});

test("both views say where tickets come from when there are none", async ({ page }, info) => {
  await enterDemo(page);
  await nav(page, "Tickets").click();
  for (const name of ["Table", "Board"] as const) {
    await view(page, name).click();
    await expect(view(page, name)).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { name: "No tickets yet" })).toBeVisible();
    await expect(main(page)).toContainText("Tickets come from approved proposals.");
    await expect(main(page).getByRole("link", { name: "Go to the incidents" })).toHaveAttribute("href", "/incidents");
    await expectUsable(page);
  }
  await page.screenshot({ path: info.outputPath("empty.png"), fullPage: true });
});

test("the chosen view is remembered, and is in the first reply of the server", async ({ page, db }) => {
  await withTickets(page, db, ["open"], "/tickets");
  await expect(page).toHaveURL("/tickets?view=table");
  await view(page, "Board").click();
  await expect(page).toHaveURL("/tickets?view=board");
  await expect(cards(page, "Open")).toHaveCount(1);
  await nav(page, "Incidents").click();
  await expect(page).toHaveURL("/incidents");
  await nav(page, "Tickets").click();
  await expect(page).toHaveURL("/tickets?view=board");
  await expect(cards(page, "Open")).toHaveCount(1);
  const reply = await page.request.get("/tickets");
  expect(new URL(reply.url()).search).toBe("?view=board");
  const html = await reply.text();
  expect(html).toContain("data-column=\"open\"");
  expect(html).toMatch(/Loading (<!-- -->)?tickets/);
  expect(html).not.toContain("role=\"table\"");
  // An address says it explicitly, and an unknown view falls back to the remembered one.
  await page.goto("/tickets?view=table");
  await expect(row(page, 1)).toBeVisible();
  await page.goto("/tickets?view=list");
  await expect(page).toHaveURL("/tickets?view=table");
});

test("the table is filtered by status, has pages, and explains when nothing matches", async ({ page, db }) => {
  await withTickets(page, db, [...Array(51).fill("open"), "done"] as Statuses, "/tickets?view=table");
  const all = page.getByRole("table", { name: "Tickets" }).getByRole("row");
  await expect(all).toHaveCount(51);
  await expect(row(page, 52)).toContainText(/Ticket 52\s*First line of 52\. Second part\.\s*Done\s*Incident #2\s*\d+ \w+ \d{4}, \d\d:\d\d UTC/);
  await expectUsable(page);
  await page.getByRole("link", { name: "Older tickets" }).click();
  await expect(all).toHaveCount(3);
  await expect(main(page).getByRole("status")).toHaveText("2 tickets on this page, newest first");
  await page.getByRole("link", { name: "Back to the newest" }).click();
  await expect(all).toHaveCount(51);

  await page.getByLabel("Status").selectOption("done");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(page).toHaveURL("/tickets?view=table&status=done");
  await expect(all).toHaveCount(2);
  await page.reload();
  await expect(page.getByLabel("Status")).toHaveValue("done");
  await page.getByLabel("Status").selectOption("in_progress");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(main(page).getByRole("status")).toHaveText("No tickets match.");
  await expectUsable(page);
  await page.goto("/tickets?view=table&status=closed");
  await expect(main(page).getByRole("status")).toHaveText("This filter is not valid.");
  await page.getByRole("link", { name: "Reset filter" }).click();
  await expect(all).toHaveCount(51);
});

const title = (page: Page) => page.getByRole("textbox", { name: "Title" });
const body = (page: Page) => page.getByRole("textbox", { name: "Description" });
const text = (page: Page) => main(page).getByRole("region", { name: /^(Description|Edit the ticket)$/ });
const status = (page: Page) => main(page).getByRole("region", { name: /^Status/ });

test("an approved ticket can be edited, and the approved text stays in the history", async ({ page, db }, info) => {
  await enterDemo(page);
  const headers = origin(page);
  const { incident } = await (await page.request.post("/api/demo-shop/scenarios/payment-service", { headers })).json();
  const run = await (await page.request.post(`/api/incidents/${incident.id}/runs`, { headers })).json();
  const read = async () => (await page.request.get(`/api/runs/${run.id}`)).json();
  await expect.poll(async () => (await read()).status, { timeout: 60_000 }).toBe("waiting_approval");
  const { proposal } = await read();
  await page.goto("/approvals");
  await page.getByRole("button", { name: "Approve" }).click();
  // From the card of the proposal, by the number if that is all it knows.
  await expect(main(page)).toContainText("Ticket #1 was created.", { timeout: 30_000 });
  await main(page).getByRole("link", { name: "Ticket #1", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: proposal.title })).toBeVisible();
  await expect(page).toHaveURL(/\/tickets\/[0-9a-f-]{36}$/);
  await expect(page).toHaveTitle("Ticket · OpsPilot");
  expect(await text(page).locator("h2 + p").textContent()).toBe(proposal.body);
  const from = main(page).getByRole("region", { name: "Where it comes from" });
  await expect(from).toContainText(/You approved this on \d+ \w+ \d{4}, \d\d:\d\d UTC\./);
  await expect(from.getByRole("link", { name: /^Incident #/ })).toHaveAttribute("href", `/incidents/${incident.id}`);
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("ticket.png"), fullPage: true });

  await page.getByRole("button", { name: "Edit" }).focus();
  await page.keyboard.press("Enter");
  await expect(title(page)).toBeFocused();
  await title(page).fill("  ");
  await body(page).fill("My own words.\n\n<b>Second</b> part.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(text(page)).toContainText("Enter a title.");
  await expect(title(page)).toBeFocused();
  await expect(title(page)).toHaveAttribute("aria-invalid", "true");
  await expect(title(page)).toHaveAccessibleDescription("Enter a title.");
  await expect(title(page)).toHaveValue("  ");
  await expect(body(page)).toHaveValue("My own words.\n\n<b>Second</b> part.");
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("ticket-edit.png"), fullPage: true });
  await title(page).fill("Restore the pool today");
  await page.keyboard.press("Enter");
  await expect(text(page).getByRole("status")).toHaveText("Changes saved.");
  await expect(page.getByRole("button", { name: "Edit" })).toBeFocused();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Restore the pool today");
  expect(await text(page).locator("h2 + p").textContent()).toBe("My own words.\n\n<b>Second</b> part.");

  for (const name of ["table", "board"]) {
    await page.goto(`/tickets?view=${name}`);
    await expect(main(page).getByRole("link", { name: "Restore the pool today" })).toBeVisible();
    await expect(main(page)).toContainText("My own words. <b>Second</b> part.");
  }
  await page.goto("/approvals");
  const history = main(page).getByRole("list", { name: "History" }).getByRole("listitem");
  await expect(history).toContainText(proposal.title);
  await history.getByText("Show the full text").click();
  await expect(history.locator("details p")).toHaveText(proposal.body);
  expect((await db.query("select title, body from public.approvals where id = $1", [proposal.id])).rows).toEqual([{ title: proposal.title, body: proposal.body }]);
  await expect(history.getByRole("link", { name: "Ticket #1" })).toHaveAttribute("href", /^\/tickets\/[0-9a-f-]{36}$/);

  // The trace knows only the number.
  await page.goto(`/investigations/${run.id}`);
  await page.getByRole("link", { name: "Ticket #1 was created" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Restore the pool today" })).toBeVisible();
});

test("text that is based on an old copy is kept, and the person decides", async ({ page, db }, info) => {
  const { tickets } = await withTickets(page, db, ["open"], "/tickets");
  const { id } = tickets[0]!;
  const read = async () => (await db.query("select title, body, status, version from public.tickets where id = $1", [id])).rows[0];
  await page.goto(`/tickets/${id}`);
  await page.getByRole("button", { name: "Edit" }).click();
  await title(page).fill("Mine");
  // An own change of the status is no conflict.
  await status(page).getByRole("button", { name: "Move to In progress" }).click();
  await expect(status(page).getByRole("status")).toHaveText("Status changed to In progress.");
  await expect(status(page).getByRole("heading", { level: 2 })).toBeFocused();
  await expect(title(page)).toHaveValue("Mine");
  expect((await elsewhere(page, id, { version: 2, status: "done", body: "Theirs." })).status()).toBe(200);
  await page.getByRole("button", { name: "Save" }).click();
  const conflict = main(page).getByRole("group", { name: "This ticket was changed elsewhere" });
  await expect(conflict).toBeFocused();
  await expect(conflict).toContainText("Status: In progress → Done");
  await expect(conflict).toContainText("Theirs.");
  await expect(conflict).not.toContainText("New title");
  await expect(title(page)).toHaveValue("Mine");
  expect(await read()).toMatchObject({ title: "Ticket 1", body: "Theirs.", version: 3 });
  await expectUsable(page);
  await page.screenshot({ path: info.outputPath("ticket-conflict.png"), fullPage: true });
  await conflict.getByRole("button", { name: "Save my text" }).click();
  await expect(text(page).getByRole("status")).toHaveText("Changes saved.");
  expect(await read()).toEqual({ title: "Mine", body: "First line of 1.\n\nSecond part.", status: "done", version: 4 });

  // The other choice.
  await page.getByRole("button", { name: "Edit" }).click();
  await title(page).fill("Mine again");
  expect((await elsewhere(page, id, { version: 4, title: "Theirs" })).status()).toBe(200);
  await page.getByRole("button", { name: "Save" }).click();
  await conflict.getByRole("button", { name: "Discard my text" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Theirs");
  expect((await read()).title).toBe("Theirs");

  // The status too says when it is outdated.
  expect((await elsewhere(page, id, { version: 5, status: "open" })).status()).toBe(200);
  await status(page).getByRole("button", { name: "Move to In progress" }).click();
  await expect(status(page).getByRole("alert")).toHaveText("This ticket was changed elsewhere, so its status was not changed. It is now Open.");
  expect((await read()).status).toBe("open");
});

test("typed text survives a lost connection, and leaving asks first", async ({ page, db }) => {
  const { tickets } = await withTickets(page, db, ["open"], "/tickets?view=table");
  await main(page).getByRole("link", { name: "Ticket 1" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await body(page).fill("A long text.");
  const api = `**/api/tickets/${tickets[0]!.id}`;
  // It is saved, but the reply does not arrive.
  await page.route(api, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(text(page).getByRole("alert")).toContainText("OpsPilot did not answer, so the change may not be saved.");
  await expect(body(page)).toHaveValue("A long text.");
  await page.unroute(api);

  const asked: string[] = [];
  page.once("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  });
  await nav(page, "Incidents").click();
  expect(asked).toEqual(["Your changes to this ticket are not saved. Leave anyway?"]);
  await expect(body(page)).toHaveValue("A long text.");
  page.once("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.evaluate(() => history.back());
  await expect.poll(() => asked).toHaveLength(2);
  await expect(body(page)).toHaveValue("A long text.");
  page.once("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.reload({ timeout: 3_000 }).catch(() => {});
  expect(asked.at(-1)).toBe("beforeunload");
  await expect(body(page)).toHaveValue("A long text.");

  // Trying again finds it saved. Then nothing is in the way.
  await page.getByRole("button", { name: "Save" }).click();
  await expect(text(page).getByRole("status")).toHaveText("Changes saved.");
  await nav(page, "Incidents").click();
  await expect(page).toHaveURL("/incidents");
  expect(asked).toHaveLength(3);
});

test("text that cannot be saved any more stays in the form", async ({ page, db }) => {
  const { tickets } = await withTickets(page, db, ["open"]);
  await db.query("update public.tickets set version = 301 where id = $1", [tickets[0]!.id]);
  await page.goto(`/tickets/${tickets[0]!.id}`);
  await page.getByRole("button", { name: "Edit" }).click();
  await title(page).fill("A new title");
  await body(page).fill("Words that took me an hour.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(text(page).getByRole("alert")).toHaveText("This ticket has been changed 300 times, the most that the demo allows. It cannot be changed any more.");
  await expect(title(page)).toHaveValue("A new title");
  await expect(body(page)).toHaveValue("Words that took me an hour.");
  await expectUsable(page);
  expect((await db.query("select title, version from public.tickets where id = $1", [tickets[0]!.id])).rows).toEqual([{ title: "Ticket 1", version: 301 }]);
});

test("text that a person or an AI wrote stays text", async ({ page, db }) => {
  const { tickets } = await withTickets(page, db, ["open"], "/tickets");
  const hostile = `<img src=x onerror="document.title='owned'"> **bold** [click](javascript:alert(1)) ${"x".repeat(100)}`;
  expect((await elsewhere(page, tickets[0]!.id, { version: 1, title: hostile, body: `${hostile}\n${"y".repeat(400)}` })).status()).toBe(200);
  for (const path of ["/tickets?view=table", "/tickets?view=board", `/tickets/${tickets[0]!.id}`]) {
    await page.goto(path);
    await expect(main(page)).toContainText(hostile);
    await expect(page.locator("main img, main a[href^='javascript']")).toHaveCount(0);
    await expect(page).toHaveTitle(/ · OpsPilot$/);
    await expectUsable(page);
  }
});

test("a demo that ends leads back to the start, and other tickets are not found", async ({ page, db, browser }, info) => {
  const { workspaceId, tickets } = await withTickets(page, db, ["open", "open"]);
  const stranger = await (await browser.newContext({ baseURL: info.project.use.baseURL, extraHTTPHeaders: { "x-forwarded-for": newAddress() } })).newPage();
  await enterDemo(stranger);
  for (const id of [tickets[0]!.id, randomUUID(), "not-an-id", "1"]) {
    expect((await stranger.goto(`/tickets/${id}`))!.status(), id).toBe(404);
    await expect(stranger.getByRole("heading", { level: 1, name: "Ticket not found" })).toBeVisible();
  }
  await expectUsable(stranger);
  await stranger.context().close();

  const detail = await page.context().newPage();
  await detail.goto(`/tickets/${tickets[1]!.id}`);
  await detail.getByRole("button", { name: "Edit" }).click();
  await title(detail).fill("Typed");
  await db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [workspaceId]);
  await detail.getByRole("button", { name: "Save" }).click();
  await expect(text(detail).getByRole("alert")).toContainText("This demo has ended");
  await expect(title(detail)).toHaveValue("Typed");
  await choose(page, 1, "Done");
  await expect(main(page)).toContainText("This demo has ended");
  expect(await shown(page)).toEqual({ open: [1, 2], in_progress: [], done: [] });
  await expect(move(page, 1)).toHaveCount(0);
  await expectUsable(page);
  await main(page).getByRole("link", { name: "Go to the start page" }).click();
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();
});

test("a visitor without a workspace is sent to the start", async ({ page }) => {
  for (const path of ["/tickets", "/tickets?view=board", `/tickets/${randomUUID()}`]) {
    await page.goto(path);
    await expect(page).toHaveURL("/");
  }
});
