import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/**
 * No serious accessibility problem, and no sideways scrolling. Tried again for a few seconds, because Next.js leaves the
 * title empty for a moment while a page refreshes its data. A lasting problem still fails.
 */
export async function expectUsable(page: Page) {
  // Contrast is measured on the finished state, not halfway through a fade.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  await expect(async () => {
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  }).toPass({ timeout: 8_000 });
}
