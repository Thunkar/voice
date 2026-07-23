/**
 * The core loop, end to end, in a real browser against a real network:
 * two fresh users (separate browser contexts = separate localStorage/PXE),
 * both fully sponsored by the Voice contract.
 *
 *   thunkar: onboard → post
 *   grego:   onboard → sees the post → opens the upvote picker
 *
 * Upvotes now require flashing a claim (mandatory attribution), so a freshly
 * grant-registered user with no badge can't upvote — the picker tells them to
 * prove a claim first. The attributed-upvote + auto-collect happy path lives in
 * org_claim.spec.ts, where the upvoter actually holds a badge.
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

test("two users: register, post, cross-user visibility — all sponsored", async ({ browser }) => {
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

  // grego has no badge, so they can't upvote: opening the picker prompts them to
  // prove a claim first, and there's no confirm button (attribution is required).
  await seenPost.getByTestId("upvote-button").click();
  const picker = seenPost.getByTestId("attribution-picker");
  await expect(picker).toBeVisible();
  await expect(picker).toContainText("Prove a claim to upvote");
  await expect(seenPost.getByTestId("upvote-confirm")).toHaveCount(0);
  // Nothing was spent — the upvote never happened.
  await expect(grego.getByTestId("balance")).toHaveText("100 dB");

  await ctxA.close();
  await ctxB.close();
});
