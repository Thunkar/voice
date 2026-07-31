/**
 * The org-claim journey, end to end in a real browser — including "Google"
 * sign-in (the local OIDC stub, which speaks the same implicit flow and signs
 * real RS256 JWTs with a deploy-attested key):
 *
 *   register → "Verify workplace" → popup sign-in → in-browser UltraHonk
 *   proof of the JWT → sponsored claim tx → 🏢 badge + 150 dB.
 *
 * Then the sybil case: a second user signs in with the SAME email (same
 * Google identity) and the claim is rejected by the nullifier.
 */
import { test, expect, type Page } from "@playwright/test";

const RUN = Date.now().toString(36);
const EMAIL = `dev-${RUN}@aztec-labs.com`;

async function onboard(page: Page, handle: string) {
  await page.goto("/");
  const input = page.getByTestId("handle-input");
  await expect(input).toBeVisible({ timeout: 120_000 });
  await input.fill(handle);
  await page.getByTestId("register-button").click();
  await expect(page.getByTestId("balance")).toHaveText("100 dB", { timeout: 120_000 });
}

/** Clicks verify, completes the stub sign-in popup with `email`. */
async function signInWithStub(page: Page, email: string) {
  await page.getByTestId("get-db-open").click();
  await page.getByTestId("verify-work-button").click();
  const popupPromise = page.waitForEvent("popup");
  await page.getByTestId("org-provider-google").click();
  const popup = await popupPromise;
  const emailInput = popup.getByTestId("stub-email");
  await expect(emailInput).toBeVisible({ timeout: 30_000 });
  await emailInput.fill(email);
  await popup.getByTestId("stub-continue").click();
  // The callback page posts the token back and closes itself.
}

test("verify workplace via Google sign-in: proof in browser, badge on chain", async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const page = ctx.newPage ? await ctx.newPage() : (undefined as never);
  await onboard(page, `worker_${RUN}`);

  await signInWithStub(page, EMAIL);

  // In-browser witness + UltraHonk proof + sponsored claim. Wasm proving is
  // the slow part — allow plenty.
  await expect(page.getByTestId("org-badge")).toHaveText("🏢 aztec-labs.com", {
    timeout: 600_000,
  });
  // 100 signup grant + 150 org reward.
  await expect(page.getByTestId("balance")).toHaveText("250 dB", { timeout: 60_000 });
  // The claim lands in "Already proven", which the panel switches to itself.
  await expect(page.getByTestId("proven-claim").first()).toContainText("aztec-labs.com");
  // The offer is gone from "Prove it" — checked on that lane, so neither a closed
  // panel nor a switched one can satisfy this on its own.
  await page.getByTestId("fund-earn").click();
  await expect(page.getByTestId("verify-work-button")).not.toBeVisible();
  await page.getByTestId("dialog-close").click();

  // ── same Google identity, different account: nullifier says no ────
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await onboard(page2, `imposter_${RUN}`);
  await signInWithStub(page2, EMAIL);
  await expect(page2.getByTestId("verify-error")).toBeVisible({ timeout: 600_000 });
  await expect(page2.getByTestId("org-badge")).not.toBeVisible();
  await page2.getByTestId("dialog-close").click();

  // Their post shows the badge to everyone else.
  await page.getByTestId("composer-input").fill(`badged post ${RUN}`);
  await page.getByTestId("post-button").click();
  const post = page.getByTestId("post").filter({ hasText: `badged post ${RUN}` });
  await expect(post).toBeVisible({ timeout: 120_000 });
  await expect(post.getByText("🏢 aztec-labs.com")).toBeVisible();

  // ── attributed upvote: "someone from aztec-labs.com liked this" ───
  // The (badge-less) imposter posts; the badged worker upvotes flashing their
  // org claim — proven against historical public state, pseudonym never
  // revealed. Attribution is mandatory: clicking upvote opens the badge picker;
  // the worker's only badge (the org claim) is pre-selected, so they confirm.
  await page2.getByTestId("composer-input").fill(`imposter post ${RUN}`);
  await page2.getByTestId("post-button").click();
  const workerView = page.getByTestId("post").filter({ hasText: `imposter post ${RUN}` });
  await expect(workerView).toBeVisible({ timeout: 60_000 });
  await workerView.getByTestId("upvote-button").click();
  await workerView.getByTestId("upvote-confirm").click();
  await expect(workerView.getByTestId("attributions")).toHaveText(
    "🏢 aztec-labs.com liked this",
    { timeout: 120_000 },
  );
  // The imposter sees the attributed like too (it's public), with no clue who.
  const imposterView = page2.getByTestId("post").filter({ hasText: `imposter post ${RUN}` });
  await expect(imposterView.getByTestId("attributions")).toHaveText(
    "🏢 aztec-labs.com liked this",
    { timeout: 60_000 },
  );
  // The imposter authored the post (100 grant − 10 post = 90). They collect the
  // upvote's author_share (1 dB) via the header "collect all" button → 91.
  const collectButton = page2.getByTestId("collect-button");
  await expect(collectButton).toHaveText("collect 1 dB", { timeout: 120_000 });
  await collectButton.click();
  await expect(page2.getByTestId("balance")).toHaveText("91 dB", { timeout: 120_000 });

  await ctx.close();
  await ctx2.close();
});
