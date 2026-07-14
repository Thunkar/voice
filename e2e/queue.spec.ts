/**
 * The action queue's headline property: a transaction the user kicked off
 * survives a page reload (≈ a crash) and resumes automatically — the post
 * still lands, exactly once, without the user doing anything.
 *
 * The job is persisted to localStorage at enqueue (before proving), so a
 * reload at any point — mid-prove (re-run from intent, idempotency-guarded) or
 * post-submit (poll the receipt) — converges on the same result.
 */
import { test, expect } from "@playwright/test";

const RUN = Date.now().toString(36);
const HANDLE = `resumer_${RUN}`;
const POST_TEXT = `queued survives reload ${RUN}`;

test("a post survives a mid-flight page reload and resumes", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  await page.goto("/");
  await expect(page.getByTestId("handle-input")).toBeVisible({ timeout: 180_000 });
  await page.getByTestId("handle-input").fill(HANDLE);
  await page.getByTestId("register-button").click();
  await expect(page.getByTestId("balance")).toHaveText("100 dB", { timeout: 120_000 });

  // Fire a post, then reload almost immediately — before it can mine.
  await page.getByTestId("composer-input").fill(POST_TEXT);
  await page.getByTestId("post-button").click();
  // A job tray appears the moment the action is enqueued.
  await expect(page.getByTestId("job-tray")).toBeVisible({ timeout: 10_000 });
  await page.reload();

  // After the reload the queue resumes the job on its own: the post lands and
  // the balance drops exactly once (100 → 90), never twice.
  await expect(page.getByTestId("balance")).toHaveText("90 dB", { timeout: 180_000 });
  await expect(page.getByTestId("post").filter({ hasText: POST_TEXT })).toBeVisible({
    timeout: 60_000,
  });

  // Give any (incorrect) double-submit a chance to fire, then assert the
  // balance is still 90 — the idempotency guard held.
  await page.waitForTimeout(8000);
  await expect(page.getByTestId("balance")).toHaveText("90 dB");

  await ctx.close();
});
