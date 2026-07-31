/**
 * Top-up in the browser: bridge Fee Juice on L1 (dev key on local networks)
 * and mint dB through the self-paying `topup` entrypoint. Proves the whole
 * "pay with currency" leg through the real UI — portal bridge, L1→L2 message
 * wait (node debug time-warp), sponsored mint.
 */
import { test, expect, type Page } from "@playwright/test";

const RUN = Math.random().toString(36).slice(2, 10);

async function onboard(page: Page, handle: string) {
  await page.goto("/");
  const input = page.getByTestId("handle-input");
  await expect(input).toBeVisible({ timeout: 180_000 });
  await input.fill(handle);
  await page.getByTestId("register-button").click();
  await expect(page.getByTestId("balance")).toHaveText("100 dB", { timeout: 120_000 });
}

test("top up: bridged Fee Juice mints dB through the UI", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await onboard(page, `topper_${RUN}`);

  // The Fund switch opens on the "prove it" lane; take the paying lane and mint
  // 50 dB (local keeps the free-form amount box — real networks are fixed-size).
  await page.getByTestId("get-db-open").click();
  await page.getByTestId("topup-open").click();
  await page.getByTestId("topup-amount").fill("50");
  await page.getByTestId("topup-button").click();

  // Bridge + message availability + sponsored mint — generous budget.
  await expect(page.getByTestId("balance")).toHaveText("150 dB", { timeout: 300_000 });

  await ctx.close();
});
