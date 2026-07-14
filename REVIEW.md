# Voice — Review Findings & Dispositions

Four parallel review passes (security, correctness, readability/maintainability,
UX) on 2026-07-11, after the verifier expansion. This file records every
finding and what was done about it. Security + correctness **independently
converged** on the same #1 issue (transaction-phase placement), which is the
strongest signal in the batch.

Legend: ✅ fixed this session · 📌 documented / deferred (with rationale) ·
🔜 product gap (contract-ready, UI/next-phase work).

## Fixed this session

| # | Severity | Finding | Fix |
|---|---|---|---|
| C1 | **critical** (sec) | MockVerifier registered on *all* networks incl. testnet → unbounded unbacked dB + fake badges + reserve drain (it verifies nothing). | Gated `mockVerifier` + its `setVerifier_country/age18` steps to `network === "local"` in `scripts/deploy.ts`. Reworked the publish-chain `dependsOn` so the always-present verifiers serialize without the now-conditional mock; mock slots in last on local. |
| §1a / H1 | **high** (both) | `register` inserted the ProfileNote + grant + one-pseudonym nullifier in the non-revertible **setup** phase, but the uniqueness check (`directory.initialize`) runs in the revertible public phase → a crafted tx that reverts publicly still persists a ProfileNote for a **victim's** pseudonym (impersonation) + burns the register nullifier + desyncs `total_minted`. | Moved all committing effects **after `end_setup()`** so they're atomic with the public uniqueness check — matches the proven `claim`/`sweep` pattern. On a taken name everything squashes; the account can retry. |
| §1b / §1c | **high** (corr) | `post` / `upvote` debited dB (and `upvote` consumed its per-msg nullifier) in setup, before the public existence/parent guards → fund loss + `total_burned` drift on a reverted post; upvoting a non-existent message consumed the nullifier + dB with no upvote (permanent lock-out). | Split into a **non-destructive solvency pre-check before `end_setup`** (so Voice never sponsors an unpayable tx) + the destructive debit/nullifier/insert **after `end_setup`** (atomic with the public guard). Added `MAX_NOTES_PER_CHARGE` global. |
| H2 | **high** (sec) | `sweep` was the one sponsored entrypoint with **no cost gate before `end_setup`** → a loop of bogus sweeps (0-earnings message_id) reverts only in public, after the fee commits → free reserve drain. | Added a historical-read pre-check (`earnings != 0` against the anchor block) before `end_setup`; bogus sweeps now fail before Voice pays. Exact-amount check + zeroing stays in public. |
| §2 | **high** (corr) | `decimal_string_to_field(sub)` kept only ASCII digits → Microsoft (UUID) and Apple (hex+dots) subs collapsed to their digit-subsequence → nullifier collisions → genuine second users falsely rejected + weakened sybil-uniqueness. | Replaced with a length-prefixed **byte-hash** (`hash_sub`) in all three JWT circuits. Added a regression test: two UUIDs with identical digits / different letters now get distinct nullifiers (both claim). |
| §5 | **medium** (corr, was "suspected" → **confirmed** on redeploy) | Deploy batched 5 action calls/tx, but the fee call counts against the protocol's 5-call limit → 6 → the full-verifier deploy failed on `[…]  Expected at most 5 function calls, got 6`. | `MAX_CALLS_PER_BATCH` 5 → **4** in the vendored `lib/aztec-kit/deploy/runner.ts` (reserve a slot for the fee), with a comment. |
| P6 | **high** (read) | `CLAUDE.md`/`AGENTS.md` documented the *opposite* of the current phase model ("guarded by `in_revertible_phase()`; don't remove it") — that guard was removed in the imperative-phases rework. Actively misleads the first-time contributor. | Rewrote the "Key invariants" section (imperative top-of-stack, TXE can't host sponsored entrypoints, capsule scope, claim-type registry). Synced both files. |
| L4 | **low** (sec) | Committed Sepolia test key; `VOICE_SECRET` fell back to a committed default on **all** networks. | Test key now reads `SEPOLIA_TEST_KEY` (env) with a throwaway fallback; deploy **fails closed** on `VOICE_SECRET` for non-local. |

## Documented / deferred (rationale)

- **H3 (high, sec) — `register_grant: 100` = free unbacked dB per sybil account.**
  This is the intended cold-start UX (PLAN "replaced by claim-gated registration
  later") and zeroing it guts onboarding + every test's assumption. It's a
  **product decision for grego**: keep the faucet for demo/local, gate
  registration behind a claim (or a top-up) for any public deploy. Not changed
  autonomously. **Flagged as the top pre-public-deploy item.**
- **M1 (medium, sec) — `config` immutable, verifier rewards init-once.** PLAN §6
  promises the operator can "raise prices / lower rewards" on a solvency dip, but
  there's no `set_config`. The fix isn't a simple `PublicMutable` — entrypoints
  read `config` in the **private** phase, which requires `PublicImmutable` (or
  `DelayedPublicMutable`). Correct fix = `DelayedPublicMutable` config; a real
  but architectural change. Deferred; reconcile PLAN with impl.
- **M2 (medium, sec) — admin-attested state roots are fully trusted + never
  expire.** Known v1 anchor (see `eth_state_verifier` comment + the answer to
  grego's header question: Aztec's BlockHeader carries no L1 state root, so
  anchoring is the app's job). Trustless path (L1→L2 blockhash message +
  in-circuit header-RLP → stateRoot) documented. Interim hardening =
  `DelayedPublicMutable` roots with expiry. Deferred.
- **§3 (medium, corr) — deploy attests Google JWKS to the MS/Apple verifiers.**
  Only bites a **non-local** deploy (local uses one stub key for all; tests
  attest each verifier's own key). Fix = fetch MS (`login.microsoftonline.com`)
  + Apple (`appleid.apple.com`) JWKS per instance. Deferred with testnet.
- **§4 / L3 (medium/low) — balance charge caps at `MAX_NOTES_PER_CHARGE = 4`.**
  A holder of many tiny notes can be unable to spend a sufficient *total*.
  Mitigated by sweep/topup merging remainders; a consolidation entrypoint (or
  largest-first pop) is the follow-up. Documented on the global.
- **L1 (low, sec) — JWT circuits don't constrain `iss`/`aud`/`exp`.** Residual
  risk is low (the nonce binds the token to the account; nullifier is one-shot).
  Constrain `aud`/`iss` before adding non-Google/MS/Apple issuers. Documented.
- **L2 / UX — attribution anonymity set.** "someone from acme.com" in a tiny org
  identifies the pseudonym (not the account). Needs a UI set-size hint
  (PLAN §12.4). Product/UI item.
- **Readability P1–P5, P7–P8** (claim-type single-source-of-truth; JWT-circuit +
  EIP-191 + test-harness dedup; `storage_proofs` provenance header; PROGRESS
  navigability). All real maintainability seams, none correctness bugs. The
  highest-leverage (P1 claims registry, P5 test harness) are worth doing before
  the verifier set grows again; captured for a cleanup pass. CLAUDE.md now
  carries the claim-type registry as an interim single reference.

## UX (product gaps — contract-ready, not in the UI) 🔜

From the UX pass; none are bugs, they're the gap between "demo" and PLAN:
1. **Top-up / "pay with currency"** — `topup` entrypoint exists, no UI. Also the
   only escape from the out-of-dB dead end. Highest-value UI gap.
2. **7 of 8 claim types** — only Google org has a flow; MS/Apple are an `authUrl`
   switch, ETH-address needs an EIP-6963 picker, ETH-balance/ENS need the
   proof-fetch wired. The "pay with data" thesis is 1/8 surfaced.
3. **Account backup/export** — the localStorage-only key is never disclosed;
   clearing storage = pseudonym + dB + badges lost, silently. Disclose + export.
4. **Humanize errors** — raw chain asserts ("Nullifier collision") reach users
   instead of "that handle is taken"; upvote/sweep errors render under the
   composer, not at the action.
5. **Human timestamps** (not "block #N"), **responsive layout** (header/feed rows
   overflow on mobile; no `@media`), **focus rings + aria-labels**, **visible
   anon-vs-attributed upvote distinction** (currently hover-only), **dB economy
   explanation**, **Profile view** (handles aren't clickable), **non-org badges**.

## Verified sound (both reviewers, so we don't re-audit)

Sponsored `NO_FROM` genuinely hides the account (no account contract in the call
tree; events carry only `pseudonym_id`). Upvote anonymity holds at the nullifier
level (SingleUseClaim derives from the owner's secret key, not a public function
of the address). `eth_verifier` + org_verifier capsule data is fully constrained
by in-circuit checks (only the vk is an unconstrained hint, pinned by the stored
hash). Anti-sybil nullifier scoping (`poseidon2([claim_type, unique_id])` +
per-circuit scope) is correct. String encoding, ENS double-keccak trie key,
two-capsule field counts, balance RLP alignment, org public-input ordering, the
deploy done()-probes, and client event decoding all check out.

## Post-fix state

7 TXE · **37 integration** (added the sub-hash regression) · 2 e2e — all green.
Redeployed on local with the gated mock + batch=4. Contracts recompiled,
artifacts regenerated.

---

# Round 2 — 2026-07-12 (grego's direction: H3, UX surfacing, trustless L1 anchor)

| Finding | Resolution |
|---|---|
| **H3** (register-grant sybil) | ✅ **Claim-gated registration.** `voiceConfig(network)`: local keeps the 100 dB faucet; every other network deploys `register_grant = 0`, which makes plain `register` revert ("Registration requires a claim"). New `register_with_claim(user, name, claim_type, claim_value, secret)` — verifier dispatch + registration + claim, fully atomic (taken name ⇒ the claim nullifier squashes too; proven by test). The claim reward IS the signup grant. Gated onboarding is in the UI (Google/MS/Apple sign-in or an ETH wallet). 4/4 integration + 2 TXE. |
| **M2** (state roots fully trusted, never expire) | ✅ **Trustless anchor implemented** (was "documented"). `packages/l1/VoiceAnchor.sol` (permissionless) reads `blockhash(n)` on-chain and sends (n, hash) as an L1→L2 message; `EthStateVerifier.anchor_root` consumes it permissionlessly (public constant secret) into an init-once anchored map; balance/ENS proofs may now carry the block header RLP (capsule slot 4) — keccak(header) must be anchored, stateRoot is read out of the header in-circuit. **No trusted party end-to-end** (proven: 2 integration tests incl. the unanchored-header rejection). Admin attestation retained ONLY for cross-chain roots (Sepolia-on-local testing); expiry still open (staleness = proving an old-but-real state; low severity, documented). |
| **§3** (deploy attested Google JWKS to MS/Apple verifiers) | ✅ Per-provider JWKS fetch + attestation (`jwksKeyHashes(url)`; MS `login.microsoftonline.com`, Apple `appleid.apple.com`). Local still uses the stub key for all three. |
| **§1b residue** (double note read; free revert-probing) | ✅ Per grego's catch: the non-destructive solvency preview + post-`end_setup` pop double-read the notes AND left public-guard reverts free (debit squashed, Voice paid the fee). Now: **one destructive pop in the setup phase** — insufficiency fails proving (no tx, Voice never pays); public-guard reverts (malicious/buggy clients only) cost the caller the price. total_burned undercount on such reverts is documented in-contract (conservative direction for solvency). |
| UX 1 (top-up) | ✅ `topup` finally has coverage (integration: bridge → mint → reserve grows) + UI (auto-appears when balance < post price; dev bridge on local, EIP-6963 wallet elsewhere). |
| UX 2 (claim types surfaced) | ✅ Claims hub lists every registry type with reward + status: Google/MS/Apple sign-in (provider-parameterized circuit pipeline, `shaPrecomputeTillKeys` filtered per token shape), ETH address (EIP-6963 + personal_sign), ETH balance (anchored-header proof in-browser). ENS stays script/test-only ("soon" in UI) — its browser flow needs a real registry on the rollup's L1. Mock country/age18 rows on local. |
| UX 3 (backup/export) | ✅ Header "⎘ backup" copies the account JSON (clipboard, download fallback); onboarding has import. |
| UX 4 (raw errors) | ✅ `humanizeError` maps contract asserts to actionable copy; upvote/sweep errors render on the post they happened on, claim errors in the hub, connection errors keep the retry. |
| UX 5 (timestamps, responsive, a11y, upvote state, dB explainer, profile view) | ✅ Relative wall-clock times from block headers (block # in the tooltip); flex-wrap + 480px media query; labels/aria/role/focus-visible; upvoted state shows a ✓ (not hover-only); footer explains the dB economy; clicking an author filters the feed to that pseudonym. |

Still deferred: **M1** (config immutability → needs `DelayedPublicMutable`),
root/anchor expiry policy, note consolidation (§4), L1/L2 attribution
anonymity-set hint (L2), real-Apple `form_post` callback. See the testnet
readiness list in PROGRESS.md.

---

# Round 3 — 2026-07-12 (M1, IVerifier, admin dashboard + a fresh 4-lens review)

New work this round, then a full security/correctness/architecture review of it.

| Item | Resolution |
|---|---|
| **M1** (config immutability) | ✅ `config` is now a **`DelayedPublicMutable<Config, 0>`**. Constructor bootstraps with initial-delay 0 (first value matures immediately — no dead window) then raises the delay to `MAX_TX_LIFETIME` (1 day; delay *increases* apply instantly). `set_config` (admin-only) schedules changes behind that full delay — the operator can tune economics on a solvency dip but never under users' feet. Private reads via `get_current_value()` (constrained against historical state, no oracle trust; sets tx expiration at the protocol-max, privacy-optimal). New views `get_config`/`get_scheduled_config`/`get_reward`/`get_admin`. |
| **IVerifier abstraction** (grego's ask) | ✅ The hand-rolled `FunctionSelector::from_signature("verify(...)") + call_private_function` — duplicated in `claim` and `register_with_claim` — is replaced by a typed `self.call(IVerifier::at(addr).verify(...))`. `IVerifier` is an interface-only contract crate (the protocol's `fee_juice_interface` idiom): empty stub body (an `assert(false)` crashes bb VK-gen — documented), no compile-time conformance to implementers (cross-contract dispatch is by address+selector — documented with the implementer list). Same selector, same trust properties (confirmed by the security review). |
| **Admin dashboard** | ✅ `#admin` route. Permissionless monitoring (reserve vs implied liability + coverage ratio, minted/burned supply, per-type registry status, latest anchor) from public views + events. Actions unlock by pasting `VOICE_ADMIN_SECRET` — re-derives the admin account in-browser, checks it against `get_admin()`: schedule config, refresh JWKS keys (rotation ops), attest cross-chain roots, dev grants. e2e-proven (monitoring loads, wrong secret rejected, correct secret unlocks). |
| **README glossary** | ✅ Every load-bearing term defined once (dB, pseudonym vs account, claim/verifier/unique_id, capsule, setup vs revertible phase, anchor vs attested root, reserve vs liability, OIDC/OrgVerifier overload, …). |

### Review findings (4 lenses on the round-3 diff) + dispositions

Correctness: **clean, no bugs** — verified `sha256_to_field` == Solidity `uint256(sha256)>>8` from the `field_from_bytes_32_trunc` source (the anchor content binding), all header RLP offsets, limb conventions, the DPM bootstrap off-by-one, and the stats arithmetic. Security + architecture surfaced the following, all **fixed this round**:

| # | Sev | Finding | Fix |
|---|---|---|---|
| S1 | **high** (sec) | `sweep` gated sponsorship on `historical_earnings != 0`, not `== amount` — anyone with one earning pot could spam `sweep(nonce, wrong_amount)`: loose check passes, Voice pays, `_sweep_public`'s exact assert reverts after `end_setup` → free reserve drain. | Pre-check now `historical_earnings == amount`: a wrong amount fails the **private** assert (no tx, no sponsorship). Only a genuine upvote-race between anchor and inclusion still reverts (the honest retry). Integration + comment updated. |
| S2 | **high** (sec) | `register` / `register_with_claim` had no setup-phase cost; a **taken name** reverts only in `_register_public` (after `end_setup`). On real networks an attacker reuses one cheap eth-address binding across fresh accounts with a taken name → repeated sponsored reverts (claim nullifier squashes each time). | Added a historical directory pre-check (WithHash stores `name[0]` at the base slot → non-zero = taken) before `end_setup`; a taken name now fails in private. The authoritative init-once check stays revertible for atomicity. To grief, an attacker must *actually* take the name (a real one-shot registration) — amplification gone. |
| S3 | **low** (sec) | `set_config` had no bounds: `author_share_bps > 10000` underflows upvote's `burn` (unprovable); `wei_per_db = 0` div-by-zeros topup. Admin-only + delayed = footgun, not exploit. | `assert author_share_bps <= 10000` + `wei_per_db > 0`. 3 TXE tests. |
| S4 | **low** (sec) | `topup` minted the dB note in the non-revertible setup phase while `_minted` accounting is revertible — if the revertible phase ever reverted, the note would persist while `total_minted` under-counts (solvency-*dangerous* direction). Latent (`_minted` can't currently revert). | Moved the note insert after `claim_and_end_setup`, atomic with `_minted`. |
| S5 | **low** (sec) | `(claim_value * WEI_PER_ETH) as u128` can wrap for astronomically large `claim_value` (> ~3.4e20 ETH). No realistic exploit. | `assert claim_value < 1e9` (far above total ETH supply). |
| A1 | **arch** | `OrgVerifier`'s `google_keys`/`add_google_key`/`has_google_key` — but the contract is reused for Microsoft & Apple, so the name is a public-ABI lie. | Renamed to `signing_keys`/`add_signing_key`/`has_signing_key` across contract + deploy + admin + tests; doc says "nothing here is Google-specific". |
| A2 | **arch** | Two independently-maintained reward tables for the mock claim types (`CLAIM_TYPES` + `CLAIM_REGISTRY`). | `CLAIM_REGISTRY` is now the single source; the deploy derives the mock steps from it. |
| A3 | **arch** | Dead export `ORG_CLAIM_TYPE` + magic claim-type literals `6n`/`7n` in the ETH flows (the OIDC flow already looked them up). | Deleted; ETH flows use `claimTypeFor(kind)` off the registry. |
| A4 | **arch** | The JWK-modulus→poseidon key hash (must stay bit-identical to the circuit) was copied in `org_proof.ts` + `admin_client.ts`. | Extracted to `scripts/jwk_hash.ts`, shared by both. |

Security review's residual notes (unchanged posture, documented): `attest_state_root` is the sharpest trust edge (fully-trusted, never-expiring — prefer the anchored path, consider expiry/multi-attester); IVerifier adds no trust vs the old dispatch. The trustless anchor, DPM delay (no post-deploy bypass), `register_with_claim` atomicity, and admin unlock were all reviewed **SOUND**.

**Post-review state: 12 TXE · 44 integration · 4 e2e — all green.** (A PC crash
mid-round OOM-killed the bb VK-gen for eth_state_verifier; `aztec compile` then
skipped it as unchanged, leaving a keyless artifact — fixed by touching the
source. And the e2e suite white-screened on Chromium's
`ERR_INSUFFICIENT_RESOURCES` under Vite dev mode; the suite now runs against the
production preview build. Both written up in PROGRESS.md.)
