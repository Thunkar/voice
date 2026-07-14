/**
 * Operator dashboard: permissionless monitoring loads, and the admin secret
 * unlocks the actions (the local deploy uses the fixed dev admin secret). Also
 * checks that a wrong secret is rejected.
 */
import { test, expect } from "@playwright/test";

// The fixed local-network admin secret (scripts/deploy.ts).
const ADMIN_SECRET = "0x0000000000000000000000000000000000000000000000000000000000ad817";
const RUN = Date.now().toString(36);

test("dashboard monitors, and the admin secret unlocks actions", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // Onboard so a client exists (the dashboard needs a connected wallet).
  await page.goto("/");
  await expect(page.getByTestId("handle-input")).toBeVisible({ timeout: 120_000 });
  await page.getByTestId("handle-input").fill(`op_${RUN}`);
  await page.getByTestId("register-button").click();
  await expect(page.getByTestId("balance")).toHaveText("100 dB", { timeout: 120_000 });

  // Enter the dashboard via the hash route.
  await page.goto("/#admin");
  await expect(page.getByTestId("stat-reserve")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("stat-coverage")).toBeVisible();

  // Wrong secret is rejected.
  await page.getByTestId("admin-secret").fill("0x1234");
  await page.getByTestId("admin-unlock").click();
  await expect(page.getByTestId("admin-message")).toBeHidden({ timeout: 30_000 });

  // Correct secret unlocks — the config scheduler appears.
  await page.getByTestId("admin-secret").fill(ADMIN_SECRET);
  await page.getByTestId("admin-unlock").click();
  await expect(page.getByTestId("schedule-config")).toBeVisible({ timeout: 30_000 });

  await ctx.close();
});
