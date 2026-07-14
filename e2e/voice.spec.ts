/**
 * The core loop, end to end, in a real browser against a real network:
 * two fresh users (separate browser contexts = separate localStorage/PXE),
 * both fully sponsored by the Voice contract.
 *
 *   thunkar: onboard → post
 *   grego:   onboard → sees the post → upvotes it anonymously
 *   thunkar: sees the upvote land
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";

// Unique per run so re-runs against the same network never collide on
// pseudonym uniqueness or duplicate-nonce rules.
const RUN = Date.now().toString(36);
const THUNKAR = `thunkar_${RUN}`;
const GREGO = `grego_${RUN}`;
const POST_TEXT = `gm from e2e ${RUN} — nobody knows it's me`;

async function onboard(page: Page, handle: string) {
  await page.goto("/");
  const input = page.getByTestId("handle-input");
  await expect(input).toBeVisible({ timeout: 120_000 }); // wallet boot + sync
  await input.fill(handle);
  await page.getByTestId("register-button").click();
  // Registration is a sponsored tx: proving + inclusion takes a moment.
  await expect(page.getByTestId("balance")).toHaveText("100 dB", { timeout: 120_000 });
}

test("two users: register, post, anonymous upvote — all sponsored", async ({ browser }) => {
  // ── thunkar registers and posts ──────────────────────────────────
  const ctxA: BrowserContext = await browser.newContext();
  const thunkar = await ctxA.newPage();
  await onboard(thunkar, THUNKAR);

  await thunkar.getByTestId("composer-input").fill(POST_TEXT);
  await thunkar.getByTestId("post-button").click();
  await expect(thunkar.getByTestId("balance")).toHaveText("90 dB", { timeout: 120_000 });
  const myPost = thunkar.getByTestId("post").filter({ hasText: POST_TEXT });
  await expect(myPost).toBeVisible({ timeout: 60_000 });
  await expect(myPost.getByText(`@${THUNKAR}`)).toBeVisible();
  // Can't upvote your own post.
  await expect(myPost.getByTestId("upvote-button")).toBeDisabled();

  // ── grego (fresh context = fresh account) sees it and upvotes ────
  const ctxB: BrowserContext = await browser.newContext();
  const grego = await ctxB.newPage();
  await onboard(grego, GREGO);

  const seenPost = grego.getByTestId("post").filter({ hasText: POST_TEXT });
  await expect(seenPost).toBeVisible({ timeout: 60_000 });
  await seenPost.getByTestId("upvote-button").click();
  await expect(seenPost.getByTestId("upvote-button")).toHaveText(/▲ 1/, {
    timeout: 120_000,
  });
  await expect(grego.getByTestId("balance")).toHaveText("98 dB", { timeout: 60_000 });
  // One upvote per account: the button stays disabled after.
  await expect(seenPost.getByTestId("upvote-button")).toBeDisabled();

  // ── thunkar sees the upvote and collects the earnings ────────────
  await expect(myPost.getByTestId("upvote-button")).toHaveText(/▲ 1/, {
    timeout: 60_000,
  });
  const collectButton = myPost.getByTestId("sweep-button");
  await expect(collectButton).toHaveText("collect 1 dB", { timeout: 60_000 });
  await collectButton.click();
  // 90 dB after the post + 1 dB swept from the upvote pot.
  await expect(thunkar.getByTestId("balance")).toHaveText("91 dB", { timeout: 120_000 });
  await expect(collectButton).not.toBeVisible();

  await ctxA.close();
  await ctxB.close();
});
