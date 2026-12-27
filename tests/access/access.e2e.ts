import { spawnSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Browser, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { readLocalSettings } from "../../scripts/dev.mjs";

const PASSWORD = "correct horse battery";
const NO_ACCESS = /This account has no access/;

type Account = { id: string; email: string };
type Stack = {
  db: pg.Pool;
  /** Runs the documented setup command. */
  createOwner(email: string, password?: string): { status: number | null; output: string };
  createAccount(email: string, extra?: object): Promise<Account>;
  accountByEmail(email: string): Promise<Account>;
};

const test = base.extend<object, { stack: Stack; compiled: void }>({
  // A visitor address per test, so the hourly limit does not add up across tests and runs.
  extraHTTPHeaders: async ({}, provide) => {
    await provide({ "x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}` });
  },
  // The development server compiles a screen on its first visit, which can outlast an assertion.
  compiled: [
    async ({}, provide, worker) => {
      for (const path of ["/", "/sign-in", "/overview", "/api/session", "/api/session/guest"]) {
        await fetch(new URL(path, worker.project.use.baseURL));
      }
      await provide();
    },
    { scope: "worker", auto: true, timeout: 120_000 },
  ],
  stack: [
    async ({}, provide) => {
      const settings = readLocalSettings()!;
      const db = new pg.Pool({ connectionString: settings.DATABASE_URL, max: 2 });
      const { auth } = createClient(settings.NEXT_PUBLIC_SUPABASE_URL!, settings.SUPABASE_SECRET_KEY!, {
        auth: { persistSession: false },
      });
      const emails: string[] = [];
      const accountByEmail = async (email: string) =>
        (await db.query("select id, email from auth.users where email = $1", [email])).rows[0];
      await provide({
        db,
        accountByEmail,
        createOwner(email, password = PASSWORD) {
          emails.push(email);
          const run = spawnSync(process.execPath, ["scripts/create-owner.mjs"], {
            encoding: "utf8",
            env: { ...process.env, ...settings, OWNER_EMAIL: email, OWNER_PASSWORD: password },
          });
          return { status: run.status, output: run.stdout + run.stderr };
        },
        async createAccount(email, extra = {}) {
          emails.push(email);
          const { data, error } = await auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, ...extra });
          if (error) throw error;
          return { id: data.user.id, email };
        },
      });
      await db.query(
        `delete from public.workspaces where id in
           (select workspace_id from public.memberships m join auth.users u on u.id = m.user_id where u.email = any($1))`,
        [emails],
      );
      await db.query("delete from auth.users where email = any($1)", [emails]);
      await db.end();
    },
    { scope: "worker" },
  ],
});

const newEmail = (name: string) => `${name}-${randomUUID()}@opspilot.test`;

async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

type Tokens = { access_token: string; refresh_token: string; expires_at: number; user: { id: string } };

const sessionCookies = async (page: Page) =>
  (await page.context().cookies()).filter((cookie) => cookie.name.includes("auth-token"));

/** Rewrites the session cookie, as time or damage would. */
async function changeTokens(page: Page, change: Partial<Tokens>) {
  const [first] = await sessionCookies(page);
  const name = first!.name.replace(/\.\d+$/, "");
  const value = "base64-" + Buffer.from(JSON.stringify({ ...(await tokensOf(page)), ...change })).toString("base64url");
  await page.context().clearCookies({ name: /auth-token/ });
  await page.context().addCookies(
    (value.match(/.{1,3000}/g) ?? []).map((part, index) => ({ ...first!, name: `${name}.${index}`, value: part })),
  );
}

async function enterDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page).toHaveURL("/overview");
}

/** What an attacker could read from this browser's cookies. */
async function tokensOf(page: Page): Promise<Tokens> {
  const parts = await sessionCookies(page);
  const value = parts.sort((a, b) => a.name.localeCompare(b.name)).map((part) => part.value).join("");
  return JSON.parse(Buffer.from(value.replace("base64-", ""), "base64url").toString());
}

const membershipsOf = async (stack: Stack, userId: string) =>
  (await stack.db.query("select workspace_id, role from public.memberships where user_id = $1", [userId])).rows;

async function expectUsable(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test("a visitor enters the demo by keyboard and sees when it ends", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/overview");
  await expect(page.getByRole("heading", { level: 1, name: "Command center" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Command center" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Demo data", { exact: true })).toBeVisible();

  const session = await (await page.request.get("/api/session")).json();
  const end = page.getByText(/^Demo ends/).locator("time");
  await expect(end).toHaveAttribute("datetime", session.expiresAt);
  await expect(end).toHaveText(/UTC$/);
  await expect(page.getByText("Integrations")).toHaveCount(0);
  expect(await page.content()).not.toContain("Integrations");
  await expectUsable(page);

  // The landing page offers the way back instead of a second workspace.
  await page.goto("/");
  await page.getByRole("link", { name: "Open your workspace" }).click();
  await expect(page).toHaveURL("/overview");
  await page.getByRole("button", { name: "Leave demo" }).click();
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();
  expect((await page.request.get("/api/session")).status()).toBe(401);
});

test("the sixth demo in an hour is refused with a readable message", async ({ page, baseURL }) => {
  for (let i = 0; i < 5; i++) {
    const reply = await page.request.post("/api/session/guest", { headers: { origin: baseURL! } });
    expect(reply.status()).toBe(201);
  }
  await page.context().clearCookies();
  await page.goto("/");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(/5 demos in the last hour\. Try again in \d+ minutes/);
  await expect(page).toHaveURL("/");
  await expectUsable(page);
});

test("the owner reaches the same workspace each time and sees Integrations", async ({ page, browser, stack }) => {
  const email = newEmail("owner");
  const first = stack.createOwner(email);
  expect(first).toMatchObject({ status: 0 });
  expect(first.output).not.toContain(PASSWORD);
  const { host } = new URL(readLocalSettings()!.NEXT_PUBLIC_SUPABASE_URL!);
  expect(first.output).toMatch(new RegExp(`^Target: ${host} [\\s\\S]*created on ${host}`));
  const owner = await stack.accountByEmail(email);
  const [membership] = await membershipsOf(stack, owner.id);
  expect(membership.role).toBe("owner");

  await signIn(page, email);
  await expectOwnerScreen(page);
  await expectUsable(page);

  // Running setup again changes nothing, and a second browser reaches the same workspace.
  const again = stack.createOwner(email, "a different password");
  expect(again).toMatchObject({ status: 0 });
  expect(again.output).toContain("Nothing was changed");
  const other = await secondPage(browser);
  await signIn(other, email);
  await expectOwnerScreen(other);
  await other.context().close();

  expect(await membershipsOf(stack, owner.id)).toEqual([membership]);
  const { rows } = await stack.db.query(
    "select workspace_id from public.audit_events where actor_id = $1 and action = 'owner_signed_in'",
    [owner.id],
  );
  expect(rows).toEqual([{ workspace_id: membership.workspace_id }, { workspace_id: membership.workspace_id }]);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/");
  await page.goto("/overview");
  await expect(page).toHaveURL("/");
});

async function expectOwnerScreen(page: Page) {
  await expect(page).toHaveURL("/overview");
  await expect(page.getByRole("navigation").getByText("Integrations (coming soon)")).toBeVisible();
  await expect(page.getByText(/Demo ends/)).toHaveCount(0);
}

const secondPage = async (browser: Browser) => (await browser.newContext()).newPage();

test("an account that only claims to be the owner is refused, and nothing is created", async ({ page, stack }) => {
  const ownerEmail = newEmail("owner");
  expect(stack.createOwner(ownerEmail).status).toBe(0);
  const owner = await stack.accountByEmail(ownerEmail);
  const intruder = await stack.createAccount(newEmail("intruder"), {
    user_metadata: { email: ownerEmail, role: "owner", workspace: "owner" },
  });

  await signIn(page, intruder.email);
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(NO_ACCESS);
  await expectUsable(page);
  expect((await page.request.get("/api/session")).status()).toBe(401);
  await page.goto("/overview");
  await expect(page).toHaveURL("/");
  expect(await membershipsOf(stack, intruder.id)).toEqual([]);

  // Registering the owner's address again does not work either.
  const settings = readLocalSettings()!;
  const visitor = createClient(settings.NEXT_PUBLIC_SUPABASE_URL!, settings.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false },
  });
  await visitor.auth.signUp({ email: ownerEmail, password: "the intruder's password" });
  await signIn(page, ownerEmail, "the intruder's password");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(NO_ACCESS);
  expect(await membershipsOf(stack, owner.id)).toHaveLength(1);
  const { rows } = await stack.db.query("select count(*)::int as n from auth.users where lower(email) = $1", [ownerEmail]);
  expect(rows[0].n).toBe(1);
});

test("a guest who claims the owner's email stays a guest, and a failed sign-in keeps the demo", async ({ page, stack }) => {
  const ownerEmail = newEmail("owner");
  expect(stack.createOwner(ownerEmail).status).toBe(0);
  const owner = await stack.accountByEmail(ownerEmail);
  await enterDemo(page);
  const before = await (await page.request.get("/api/session")).json();

  const tokens = await tokensOf(page);
  const settings = readLocalSettings()!;
  const reply = await fetch(`${settings.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/user`, {
    method: "PUT",
    headers: {
      apikey: settings.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: ownerEmail, data: { role: "owner", email: ownerEmail } }),
  });
  expect(reply.ok).toBe(false);

  await signIn(page, ownerEmail, "a guessed password");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(NO_ACCESS);
  expect(await (await page.request.get("/api/session")).json()).toEqual(before);
  await page.goto("/overview");
  await expect(page.getByText("Integrations")).toHaveCount(0);
  expect(await membershipsOf(stack, owner.id)).toHaveLength(1);
  expect(await membershipsOf(stack, tokens.user.id)).toEqual([expect.objectContaining({ role: "guest" })]);
});

test("setup refuses an email that someone else registered first", async ({ stack }) => {
  const account = await stack.createAccount(newEmail("early"));
  const run = stack.createOwner(account.email);
  expect(run.status).toBe(1);
  expect(run.output).toContain("Another account already uses this email");
  expect(await membershipsOf(stack, account.id)).toEqual([]);
});

test("an expired guest is told so, and an account without a workspace has no access", async ({ page, stack }) => {
  await enterDemo(page);
  const { user } = await tokensOf(page);
  const [{ workspace_id: workspaceId }] = await membershipsOf(stack, user.id);

  await stack.db.query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [workspaceId]);
  await page.goto("/overview");
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("status")).toHaveText("Your demo has ended. You can start a new one.");
  await expect(page.getByRole("button", { name: "Try the demo" })).toBeVisible();

  await stack.db.query("delete from public.workspaces where id = $1", [workspaceId]);
  await page.goto("/overview");
  await expect(page).toHaveURL("/sign-in");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(NO_ACCESS);
});

test("setup names its target before it asks for anything", async ({ stack }) => {
  const run = stack.createOwner("");
  expect(run.status).toBe(1);
  const { host } = new URL(readLocalSettings()!.NEXT_PUBLIC_SUPABASE_URL!);
  expect(run.output).toMatch(new RegExp(`^Target: ${host} [\\s\\S]*Set OWNER_EMAIL`));
});

test("scripts in the page cannot read the session cookie", async ({ page }) => {
  await enterDemo(page);
  const cookies = await sessionCookies(page);
  expect(cookies.length).toBeGreaterThan(0);
  const days = (cookie: { expires: number }) => (cookie.expires - Date.now() / 1000) / 86_400;
  for (const cookie of cookies) {
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax" });
    expect(days(cookie)).toBeGreaterThan(6.9);
    expect(days(cookie)).toBeLessThanOrEqual(7);
  }
  expect(await page.evaluate(() => document.cookie)).toBe("");
});

test("an expired token is renewed once and saved", async ({ page, stack }) => {
  await enterDemo(page);
  const { user, refresh_token: original } = await tokensOf(page);
  const refreshes = async () =>
    (await stack.db.query("select count(*)::int as n from auth.refresh_tokens where user_id = $1", [user.id])).rows[0].n;
  expect(await refreshes()).toBe(1);

  await changeTokens(page, { expires_at: 1 });
  const reply = await page.goto("/overview");
  await expect(page).toHaveURL("/overview");
  expect(reply!.headers()["cache-control"]).toContain("no-store");
  const renewed = await tokensOf(page);
  expect(renewed.refresh_token).not.toBe(original);
  expect(renewed.expires_at).toBeGreaterThan(Date.now() / 1000);
  expect(await refreshes()).toBe(2);

  await page.goto("/overview");
  expect(await tokensOf(page)).toEqual(renewed);
  expect(await refreshes()).toBe(2);
});

test("simultaneous requests with an expired token stay signed in", async ({ page }) => {
  await enterDemo(page);
  await changeTokens(page, { expires_at: 1 });
  const cookie = (await sessionCookies(page)).map(({ name, value }) => `${name}=${value}`).join("; ");
  const paths = ["/overview", "/api/session", "/overview", "/api/session", "/overview", "/api/session"];
  const replies = await Promise.all(
    paths.map((path) => page.request.get(path, { headers: { cookie }, maxRedirects: 0 })),
  );
  expect(replies.map((reply) => reply.status())).toEqual(paths.map(() => 200));
  expect((await page.request.get("/api/session")).status()).toBe(200);
  await page.goto("/overview");
  await expect(page).toHaveURL("/overview");
});

test("a screen that cannot load offers a retry that works", async ({ page }) => {
  await enterDemo(page);
  const { access_token: working } = await tokensOf(page);
  // This character cannot be sent in a header, so the check fails the way a lost connection does.
  await changeTokens(page, { access_token: "✓" });
  await page.goto("/overview");
  await expect(page.getByRole("heading", { name: "This screen could not load" })).toBeVisible();
  await expectUsable(page);
  await changeTokens(page, { access_token: working });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Command center" })).toBeVisible();
  await expect(page.getByText(/Demo ends/)).toBeVisible();
});
