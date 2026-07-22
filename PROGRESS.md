# Voice — Build Progress Log

Running log of what got built, what works, and the decisions made along the way.
Companion to [PLAN.md](PLAN.md). Times are session-relative, newest section last.

## TL;DR — session outcome

**The whole core loop works end-to-end**: pseudonymous registration, posting,
anonymous upvoting, author earnings collection, and verifier-gated claims with
cross-account sybil resistance — all sponsored by the contract itself, all
private-balance, all serverless. **27/27 TXE · 9/9 integration · e2e green in
a real browser.** A local network with everything deployed is (probably still)
running; the app is at http://localhost:5179.

Not done yet: real ZK verifiers (the mock verifier marks the exact swap-in
point for `std::verify_proof_with_type`), claim badges & top-up in the UI,
upvote attribution wiring, testnet deploy. Nothing is committed to git.

## Status snapshot

| Tier | Status |
|---|---|
| Scaffold (workspaces, vendored kit, toolchain) | ✅ done |
| Voice contract core | ✅ compiles, **16/16 TXE tests green** |
| Integration tests (vitest, in-process network) | ✅ **6/6 green — sponsored NO_FROM flow proven end-to-end** |
| Deploy script (local network) | ✅ publishes Voice + bridges 1000 FJ reserve, idempotent |
| Frontend (Vite + React + vanilla-extract) | ✅ built, typechecked, **running at localhost:5179** |
| e2e (Playwright) | ✅ **green — 2 users: onboard → post → anon upvote, 25s** |
| Sweep (earnings → private notes) | ✅ all tiers (TXE, integration, e2e collects in-browser) |
| Claim system (registry + entrypoint + mock verifier) | ✅ 27/27 TXE — cross-account sybil dedup proven |
| **Org verifier (StealthNote-style, real JWT proofs in-contract)** | ✅ **14/14 integration incl. 2 under REAL ClientIVC proving (~7s/claim)** |
| zkpassport verifiers (age/country) | ⏳ next — same recursion plumbing, now proven |
| Claim UI (Google sign-in, badges), top-up UI, attribution | ⏳ next |
| Testnet deploy | ⏳ next (`npm run deploy:testnet` is wired, unexercised) |

## Claim system (the pluggable-verifier architecture, live)

- **Interface** (every verifier): private
  `verify(user, claim_type, claim_value, secret) -> [claim_type, claim_value, unique_id]`,
  dispatched from `Voice.claim` by `FunctionSelector::from_signature` +
  `call_private_function` — verifiers are plugged in by address, Voice has no
  compile-time dependency on them.
- **Registry**: `verifiers: Map<claim_type, PublicImmutable<VerifierConfig>>` —
  init-once per type (a verifier can't be swapped under existing claims),
  privately readable, admin adds types via `set_verifier`.
- **Anti-sybil nullifier**: `poseidon2([claim_type, unique_id])`, pushed in the
  *revertible* phase along with the reward note and the public badge write —
  the three land or fail together. TXE proves: same secret claims country AND
  age (scope separation, zkpassport-style), but any type twice — even from a
  *different account* — hits "duplicate siloed nullifier".
- **MockVerifier** (`packages/contracts/verifiers/mock_verifier`):
  `unique_id = poseidon2([secret, claim_type])`; its body is the marked
  swap-in point for `std::verify_proof_with_type` (note: the docs'
  `bb_proof_verification` helper lib does NOT exist at rc.2 — stdlib call it is).
- Deploy script publishes the verifier and registers country (75 dB) / age18
  (50 dB) claim types; `done`-gating probes the init-once registry via a
  simulate-that-reverts.
- Deploy gotcha found: two same-account contract publishes in one wave race on
  the local sequencer (one tx stuck "pending" forever, subsequent runs hit
  NULLIFIER_CONFLICT). Fixed by serializing waves via `dependsOn`; a wedged
  network needs a restart (kill the pids holding :8080/:8545 — `pkill` on the
  wrapper is not enough).

## Org verifier — ✅ DONE, proven under real ClientIVC proving

**The StealthNote verifier works end-to-end with real proofs.** A user holding
a Google-shaped RS256 JWT (RSA-2048, verified email at a workplace domain,
OIDC nonce committed to their Aztec account) generates an UltraHonk proof
(~5s), ships it in a capsule, and `OrgVerifier` verifies it with
`std::verify_proof_with_type` inside a private function. Voice nullifies the
`sub`-derived nullifier, mints 150 dB, attaches the domain badge. **The whole
sponsored claim tx proves under ClientIVC in ~7s** (native bb), and a
tampered inner proof fails to prove — the recursion constraint is enforced
for real, not just in simulation.

Pieces:
- `packages/circuits/org_jwt` — circuit fork (see design notes below), compiles
  on nargo 1.0.0-beta.22.
- `packages/circuits/noir_jwt` — **vendored noir-jwt v0.5.1 (MIT, saleel)**
  with deps bumped for beta.22 and two patches (below). Upstreamable.
- `packages/contracts/verifiers/org_verifier` — the verifier contract
  (vk-hash pinned, admin-attested Google JWKS poseidon hashes, capsule blob
  `vk(115) ‖ proof(410) ‖ [pubkey_hash, domain_packed, nullifier]` = 528 fields).
- `scripts/org_proof.ts` — the whole client pipeline (test-JWT signing,
  noir-jwt witness inputs, UltraHonk proving, recursive artifacts, Google JWKS
  hashing, vk-hash derivation for deploys). This is the reference for the
  future in-browser Google-sign-in flow.
- Tests: `org_claim.test.ts` (3: happy, cross-account sub dedup, claim-value
  binding) + `org_claim_proven.test.ts` (2, **real proving**: valid claim
  proves + lands; tampered proof rejected).
- Deploy publishes OrgVerifier pinned to the circuit vk-hash and attests
  Google's **live JWKS keys** (fetched + poseidon-hashed at deploy time;
  TS poseidon2 verified equal to the circuit's).

**Terrain findings (the porting war stories, for whoever does this next):**
1. noir-jwt v0.5.1 pins libs too old for nargo beta.22. Fix: vendor + bump
   (rsa 0.11.1, sha256 0.3.0, base64 0.5.0, bignum 0.10.0, nodash 0.45.0) and
   add `poseidon` 0.3.0 (poseidon2 left the stdlib in newer noir).
2. bignum 0.8→0.10 changed the Barrett reduction param: noir-jwt's JS computes
   `(1 << (2*2048 + 4)) / n`, bignum 0.10 wants `+ 6`. Recomputed in our script.
3. noir_base64 0.5 added a boundary check (bytes past the vec len must be 0);
   noir-jwt's rotate-on-overflow fill left garbage there. Patched the vendored
   lib to zero the tail.
4. sha256 0.3.0's `sha256_var` takes u32 (was u64) — one-line patch.
5. bb.js `generateRecursiveProofArtifacts` returns **empty proofAsFields**
   (upstream stub) — but UltraHonk proof bytes ARE fields; chunk by 32.
6. `verifierTarget: 'noir-recursive'` yields the **ZK** proof shape
   (458 fields) which `PROOF_TYPE_HONK` rejects — bb enforces 410 at
   contract-compile (VK-gen) time with a beautiful error. Use
   `'noir-recursive-no-zk'`: the inner proof is a private input (never
   published), ZK buys nothing.
7. `@aztec/foundation` poseidon2Hash == circuit poseidon2 (verified) — real
   Google JWKS keys can be hashed TS-side.

**v1 tradeoffs, documented:** `iss`/`aud`/`exp` are not constrained (any RS256
JWT from an attested key with our nonce scheme works — fine while the attested
keys are Google's, revisit when adding more issuers); rotated-out Google keys
stay valid (init-once registry); nullifier scope is a circuit constant.

**Still to do for org claims:** upvote attribution reading claims state, and
pointing the flow at real Google (set GOOGLE_CLIENT_ID; the app + manifest are
already wired for accounts.google.com on non-local networks).

## Overnight session (Jul 11): fee-guard redesign + upvote attribution

**Fee guard redesign (per grego's direction):** `max_sponsored_fee` is gone
from Config. The sponsoring branch of every entrypoint now asserts
**top-of-stack** instead (SubscriptionFPC's rule):
```rust
if !self.context.in_revertible_phase() {
    assert(self.context.maybe_msg_sender().is_none(), "Sponsored calls must be top of stack");
    self.context.set_as_fee_payer();
    self.context.end_setup();
}
```
When Voice's function is the tx entrypoint, the contract controls the entire
call tree — nothing foreign can ride on its fee, so the gas cap was
protecting against nothing the entrypoint discipline doesn't already cover.
TXE still works (calls from accounts land in the revertible branch, which
never sponsors). One consideration parked for later: `max_fees_per_gas` /
priority fees are chosen by the tx sender even at top-of-stack — if
sequencer priority-fee games ever matter, that's the one dimension the
top-of-stack assert doesn't bound.

**Round 2 (same day, per grego's review): fully imperative phases.** The
`if !in_revertible_phase()` branch is gone — every sponsoring entrypoint now
unconditionally asserts top-of-stack and runs
`set_as_fee_payer(); end_setup();`. If the call isn't in the setup phase,
`end_setup()` itself rejects it — the contract states its contract, no
accommodation branch. Note deliveries also became self-describing
(`.with_sender(user)`, SubscriptionFPC-style) instead of leaning on the
wallet's `sendMessagesAs` default.

**Consequence: TXE cannot host these functions at rc.2.** The TXE server
unconditionally pre-enters the revertible phase for every call
(`txe_oracle_top_level_context.js`: "Since TXE bypasses the account
contract... minRevertibleSideEffectCounter = 1") — even with the
`from: Option::none()` oracle variant (which otherwise works: we added a
`call_sponsored` helper that calls `private_call_new_flow` with no from).
So a callee's `end_setup()` can never succeed under TXE, by construction.
Resolution: happy paths + multi-step flows migrated to the integration tier
(now **22 tests**, all real phases/fees); TXE keeps what fires before
`end_setup` or isn't sponsored (**7 tests**). Upstream ask worth filing: a
TXE flow that starts in the setup phase when `from` is none — that would
restore full TXE coverage for FPC-style contracts.

**zkpassport correction (grego's catch):** the earlier "same bb version"
claim was wrong — `@aztec/bb.js@4.2.0-aztecnr-rc.2` is the March 2026
`v4.2.0-nightly.20260327` (the *4.2 line's* aztec-nr rc), 4269 commits from
and **not an ancestor of** v5.0.0-rc.2. **No public v5 branch exists** —
circuits main + latest SDK pin bb 4.2; the aztec-packages vendored submodule
is a Nov 2025 commit used to build the L1 Solidity verifier with
zkpassport's own bb pin. Today's production zkpassport proofs are therefore
NOT verifiable under our v5 recursion. The integration design survives
unchanged (formats/nullifier/commitments all verified), gated on a
bb5-aligned circuits release — that's the ask to the team. Fallback exists
(L1 verify + portal attestation) but is clunky. Doc updated:
docs/zkpassport-integration.md.

**Upvote attribution — ✅ all tiers.** `upvote(user, message_id,
attribution_type, attribution_value)` now proves non-zero attributions in
private against the upvoter's own claim via
`public_storage_historical_read(context.anchor_block_header, slot, address)`
— slot from `self.storage.claims.at(pseudonym).at(type).get_storage_slot()`,
readable in a private context because it's a membership proof against the
anchor block's public data tree: nobody learns *whose* slot was read.
The public `Upvoted` event carries (type, value) → the feed renders
**"🏢 aztec-labs.com liked this"** with zero linkability to the pseudonym.
TXE: attribution happy path + wrong-value + no-claim rejections (29/29).
UI: a second "▲ 🏢" button appears when the viewer holds an org badge;
attributed likes render under posts. e2e: the badged worker attributed-upvotes
the imposter's post; both browsers see the org-tagged like (2/2 e2e green).

**zkpassport SDK — investigated, integration designed, one blocker.**
Full findings + verifier design in
[docs/zkpassport-integration.md](docs/zkpassport-integration.md). Headline:
their "compressed" outer proofs are poseidon2-transcript ZK UltraHonk at
**exactly our bb version** (4.2.0-aztecnr-rc.2), vk = 115 fields, proof = 508
(`PROOF_TYPE_HONK_ZK = 7`), vk hashes published + Ethereum-anchored, scoped
nullifier = per-(passport, domain, scope) — drop-in for our `unique_id`. The
age/country verifiers are org_verifier twins (~a day of work). Only blocker:
no headless way to *generate* a test proof — needs one dev-mode ProofResult
from the ZKPassport mobile app (or their in-progress Aztec fixtures branch)
to make the verifier testable. Questions for the team are in the doc.

## Org claim e2e — ✅ full browser journey including "Google" sign-in

`e2e/org_claim.spec.ts` (green, ~40s incl. two in-browser proofs):
register → **Verify workplace** → OIDC popup sign-in → in-browser witness +
UltraHonk proof (bb.js wasm, threads via COOP/COEP) → sponsored claim with the
proof capsule → **🏢 aztec-labs.com badge** in the header and on the user's
posts (from public ClaimAttached events) → +150 dB. Then the sybil case: a
second account signs in with the *same* email and the claim is rejected by the
nullifier, badge denied.

Since Playwright can't drive real Google, a **local OIDC stub**
(`scripts/oidc-stub.ts`, port 8677) plays it: same implicit flow
(`/authorize` → redirect with `#id_token`), real RS256 JWTs signed by a
persistent key (`.oidc-stub/key.pem`) that `npm run deploy` attests on local
networks, deterministic `sub` per email (so same-email = same Google identity,
which is what the dedup test needs). The app itself is provider-agnostic —
`deployment.oidc` switches between the stub and accounts.google.com.

New app surface: `VerifyWork` card (phase-narrated: sign-in → keys → witness →
prove → send), `org_claim.ts` (the browser twin of scripts/org_proof.ts),
badges in Header + Feed, `public/oauth-callback.html`.

Traps found and fixed on the way (each cost a debugging round):
1. **COOP kills OAuth popups**: cross-origin isolation (required for
   multithreaded proving) severs `window.opener` across the provider hop, so
   the classic postMessage handoff can never work. Fix: the callback page
   writes the token to localStorage (shared per-origin across browsing context
   groups) and the app polls. Keep this in mind for real Google too.
2. **COEP blocks the JWKS fetch**: the provider must send CORS +
   `Cross-Origin-Resource-Policy: cross-origin` (the stub now does; verify
   real Google's headers when wiring it, else proxy the JWKS).
3. **Deploy `done()` probes ran before contracts existed**: the runner
   evaluates them at inventory time; probes that treat "throws" as "done" skip
   every action on a fresh network. Rule: probe with a read view where success
   = done, catch = not done (`get_verifier` / `has_google_key` views added).
4. Same-account action batches cap at 5 calls per tx *including* the fee call
   — `fundVoice` pushed to its own wave.
5. Local deploys now use a **fixed dev admin secret** (addresses stable across
   re-runs; override with VOICE_ADMIN_SECRET).

## Org verifier — original design notes (kept for reference)

Research findings (rc.2-exact):
- `std::verify_proof_with_type(vk, proof, public_inputs, key_hash, proof_type)`
  with `PROOF_TYPE_HONK = 0`; **UltraHonk VK = 115 fields, proof = 410 fields**
  (`ULTRA_VK_LENGTH_IN_FIELDS`, `RECURSIVE_PROOF_LENGTH`). Reference call site:
  protocol circuits `types/src/proof/proof_data.nr` — the backend itself
  asserts `key_hash` matches the vk, so storing the vk hash and taking the vk
  as unconstrained input is sound.
- The inner JWT proof is a **private input** to the contract proof — never
  published — so plain (non-ZK) UltraHonk with the default poseidon transcript
  is the right inner artifact.
- **Capsules** carry the ~528-field blob (vk ‖ proof ‖ [pubkey_hash,
  domain_packed, nullifier]): TS `Capsule(contract, slot, fields)` on the
  interaction, Noir `aztec::oracle::capsules::load` in the verifier.
  `Voice.claim`'s uniform `verify((Field),Field,Field,Field)` interface is
  untouched.
- Circuit (fork of StealthNote's, which is noir-jwt v0.5 + RSA-2048 +
  partial SHA): replace the ephemeral-key nonce binding with
  `nonce == Poseidon2([account, account_salt])` (binds the JWT to the Aztec
  account; salt keeps the address out of Google's logs), add
  `nullifier = Poseidon2([sub_as_field, scope])` (one claim per Google
  identity), pack the domain into one field (≤31 bytes) as the claim value.
  Public inputs: `[account, pubkey_hash, domain_packed, nullifier]` (params
  then returns).
- `org_verifier` contract: stores `circuit_vk_hash` (PublicImmutable) +
  admin-addable Google JWKS key hashes (`Map<Field, PublicImmutable<bool>>` —
  init-once; rotated-out keys stay valid, noted as a v1 tradeoff), asserts
  `account == user`, checks the key registry, verifies the proof, returns
  `[claim_type, domain_packed, nullifier]`.
- Toolchain: nargo bundled with aztec rc.2 is `1.0.0-beta.22`; noir-jwt
  requires `>=1.0.0` ✓.
- Open validation question: whether simulation-without-proving actually checks
  the recursion constraint (TXE / realProofs=false likely does NOT) — the
  honest end-to-end check needs one integration run with `proverEnabled: true`.

## Four-lens review + fixes (Jul 11 cont.) — see REVIEW.md

Ran security / correctness / readability / UX reviews in parallel; full
findings + dispositions in **REVIEW.md**. Security and correctness independently
converged on transaction-phase placement as the #1 issue. Fixed this session:
mock verifier gated to local (C1, was mintable on testnet); register/post/upvote
committing effects moved after `end_setup` with a non-destructive solvency
pre-check (H1 impersonation + §1 fund-loss/lockout); sweep free-drain gated with
a historical earnings pre-check (H2); MS/Apple `sub` nullifier switched from
decimal-parse to a length-prefixed byte-hash + regression test (§2); deploy
batch size 5→4 to leave room for the fee call (§5, confirmed on redeploy);
CLAUDE.md/AGENTS.md phase-model doc corrected (P6); secret hygiene (L4). Deferred
with rationale: register-grant sybil (H3, product call), config/reward
mutability (M1, needs DelayedPublicMutable), state-root trust/expiry (M2),
non-local MS/Apple JWKS (§3), note-consolidation (§4). State after fixes:
**7 TXE · 37 integration · 2 e2e green**, redeployed.

## Ethereum verifiers (Jul 11 cont.) — address ✅, balance ✅, ENS ✅

grego asked for three Ethereum claims. Status:

**Address ownership — ✅ 4/4.** `verifiers/eth_verifier` (see earlier entry).

**ETH balance — ✅ 3/3.** `verifiers/eth_state_verifier` claim_type 7, reward
200. Verifies a real Merkle-Patricia **account proof** (`eth_getProof`) inside
a private function — the vendored `storage_proofs/` MPT module
(keccakf1600-backed) from aztec-packages' storage_proof_test_contract — that
the personal_sign signer holds ≥ N ETH, against an **admin-attested L1 state
root** (v1 anchor; `attest_state_root` + init-once `attested_roots` map).
Fixture: `scripts/eth_state_proof.ts` `fetchAccountProof` (node/account
encoding ported from the reference `account_proof_fetcher.ts`). Tests cover
happy path (≥100 ETH vs anvil funder), over-threshold rejection, and
unattested-root rejection. Trust-anchor upgrade path documented: L1→L2
blockhash message → header-RLP → stateRoot, replacing admin attestation.

**ENS ownership — ✅ 2/2 (was blocked, now fixed).** Root cause of the
storage-leaf failure: the storage TRIE is keyed by `keccak(keccak(node ‖ 0))`
— TWO hashes (the mapping-slot hash, then the trie-key hash of it) — and
`verify_ens` fed only the single `keccak(node ‖ 0)`. Localized it by
generating isolated Noir tests from BOTH a real Sepolia ENS storage proof and
the anvil mock (both passed in isolation → the crypto was right, the contract's
key derivation was wrong). Also fixed a label-packing mismatch (contract packed
all 31 bytes; convention is right-aligned over the real length). claim_type 8,
reward 120. The scaffolding tests were removed after they served their purpose.

**On the admin-attested root (grego's question):** the reference
storage_proof_test_contract does NOT use the block header for L1 state — it
takes the root as a plain parameter and only checks proof-internal
consistency. Aztec's BlockHeader has no L1 state-root field. So admin
attestation is a real design choice, and it's actually what makes cross-chain
proofs *testable* (we attest a Sepolia root on a local Aztec net). Trustless
path documented in the contract: an L1 anchor contract posting
(blockNumber, blockhash) via L1→L2 message + in-circuit header-RLP → stateRoot.

**Real-data validation:** balance now has a live test proving grego's Sepolia
account (0xFa63…5b73) holds ≥ 1 ETH via a real `eth_getProof` against a live
Sepolia RPC, attested and verified in-circuit. ENS storage-leaf machinery was
also validated against the real Sepolia ENS registry root record before the
fix landed.

**(historical note: this section previously read "contract complete +
compiling, fixture WIP" — resolved same session.)** Same contract (claim_type 8): a **two-level**
proof — account proof of the ENS registry (→ its storage root) + a **storage
proof** that `records[namehash].owner` == the signer. The namehash is
recomputed in-circuit from the label (keccak chain), so the display name binds
to the proven node; claim_value = packed label, unique_id = namehash. Two
capsules (slots 2+3) because both proofs exceed the single-capsule field
limit (which sits between 1094 and ~1540 fields — discovered empirically).
The registry address is a constructor param (mainnet default; tests point at
an anvil mock planted via `anvil_setStorageAt`).

What works: contract compiles (8.1 MB artifact); capsule loading (once scope
was fixed to `user` — the load scope MUST equal the `Capsule` ctor's scope
arg; balance was silently skipped until I matched it); the account-proof half
(shares the proven balance machinery); the fixture generates correct field
counts (966 + 842). **The one failing assert is the storage-slot leaf match**
(`assert_eq(slot_leaf, compute_slot_hash(...))`). This is genuinely new
ground — the reference storage_proof_test_contract only ever exercises
`account_proof`; **no reference fixture builds a StorageSlot from real
getProof data**, so the value/node encoding for the storage leaf is
unvalidated. Leading hypotheses (for the next session, with grego aware):
(a) the storage value encoding — `StorageSlot { value, value_length }` may
need the raw 32-byte word vs the RLP-stripped minimal bytes; (b) a
`verify_path_section` nibble-index edge case on the storage trie; (c) the
node-parse for storage (vs account) nodes. Balance proves the account half is
right, so it's isolated to the storage-proof leg. All code retained
(contract, fixture `fetchEnsProof`, test) so it's a focused resume.

## Active work order (Jul 11, from grego — iterate autonomously)

1. **Ethereum verifiers** (grego: "love the ens idea, we need 3 things"):
   a. **Address ownership — ✅ DONE (4/4 integration).**
      `verifiers/eth_verifier`: user personal_signs
      `"Voice binds 0x<aztec account>"`; the contract rebuilds the EIP-191
      message from `user` (hex-encoding in-circuit), keccaks it, verifies the
      secp256k1 sig against a capsule-hinted pubkey, derives the address
      (keccak(pubkey)[12..]) and requires it == claim_value. unique_id =
      address. Tests: happy, same-address-second-pseudonym (nullifier),
      replayed-binding rejected, address-mismatch rejected
      (test/integration/eth_claim.test.ts, viem-signed). claim_type 6,
      reward 100. Deploy wiring + UI (EIP-6963 wallet picker like
      private-voting's bridge.ts) pending.
      rc.2 note: `#[contract_library_method]` doesn't exist — module-level
      helper fns outside the `contract` block instead.
   b. **ENS ownership** — needs L1 state: registry/resolver slot proofs.
   c. **ETH balance** — account-proof (MPT) against an L1 state root.
      **Example FOUND**: `noir-projects/noir-contracts/contracts/test/
      storage_proof_test_contract` in aztec-packages (nightly checkout) —
      complete MPT verification (~1078 lines: keccak.nr, branch/extension/
      account/slot hashing, path_verification.nr), account proofs verified in
      enqueued PUBLIC static calls (AVM keccak is cheap), storage-slot proofs
      driven from private with capsule hints. Vendor `src/storage_proofs/`
      into our workspace (check rc.2 API drift). The state root is a
      PARAMETER — trust anchor is ours: proposed design = a tiny permissionless
      L1 "anchor" contract that sends (blockNumber, blockhash) as an L1→L2
      message; consumer proves header-RLP → stateRoot from the blockhash
      in-circuit. Alternative for v1: admin-attested recent state roots
      (init-once map like JWKS keys). (Facts module turned out to be a
      PXE-local store — not the anchor.)
2. **Microsoft 365 org claims — ✅ DONE (2/2 integration).**
   `packages/circuits/org_jwt_ms`: fork without the `email_verified` assert
   (MS Entra id_tokens don't carry it — trust anchor is the attested MS JWKS
   keys + tenant-issued email) and `MAX_SUB_LENGTH = 40` (MS subs are 36-char
   UUIDs — the 30-char Google bound was a "Cannot satisfy constraint" trap).
   Deployed as a SECOND OrgVerifier instance (same contract, different
   vk_hash + key set), claim_type 4. Instance-isolation note: wrong-circuit
   proofs are rejected by the backend at PROVING time (vk-hash binding is not
   a witness-level check) — enforcement class proven by the tamper test in
   org_claim_proven.
3. **Apple — ✅ DONE (2/2 integration)** as a provider-agnostic
   **unique-account circuit** (`packages/circuits/account_jwt`): RS256 +
   nonce binding + email_verified, NO domain — claim_value is the constant 1;
   `MAX_SUB_LENGTH = 48` (Apple subs ~44 chars). Third OrgVerifier instance,
   claim_type 5, reward 50. Decision: NOT gated on `real_user_status` — Apple
   only includes it on first-ever authorization, which would make re-claims
   impossible; "unique verified Apple account" is the honest claim.
4. Deploy publishes all verifier instances + registers claim types
   1/2 (mock country/age), 3 (Google org), 4 (MS org), 5 (Apple), 6 (Ethereum
   address). Claim-type registry documented here = the source of truth.
   UI flows for MS/Apple/eth are pending (MS/Apple need only an `authUrl`
   switch on the existing VerifyWork flow; eth needs an EIP-6963 wallet
   picker like private-voting's bridge.ts).
5. Status: **7/7 TXE · 30/30 integration (6 suites) · 2/2 e2e** after all of
   the above.

## What's next (ordered)

1. **zkpassport verifiers** — replace MockVerifier body with
   `std::verify_proof_with_type(vk, proof, public_inputs, vk_hash, HONK)`;
   coordinate with the (in-house) team on committed-inputs layout and
   per-scope identifier derivation. ~20k gates, so browser proving is fine.
2. **Org JWT verifier** — fork StealthNote's circuit, rebind nonce to the user,
   admin-updatable Google JWKS key-hash set.
3. **Claim UI** — badges on posts/profiles (ClaimAttached events are already
   emitted and get_claim is queryable), claim wizard, upvote attribution
   (needs the historical-public-read of claims in `upvote`; the params are
   already in the signature, currently required to be 0).
4. **Top-up UI** — `topup` entrypoint is implemented + the L1 bridge shim is
   vendorable from private-voting; untested beyond compile.
5. **Hardening (PLAN M6)** — top-of-stack/sandwich analysis, fee calibration
   with real constants instead of the loose `max_sponsored_fee`, reserve-ratio
   reporting, register-grant removal once claims gate registration.

**Sweep design decision** (replaces the partial-note plan for v1): the client
passes the pot amount it read; the private phase mints the BalanceNote *after*
`end_setup` (revertible on purpose), and the public phase asserts
`earnings[message_id] == amount` and zeroes it. If an upvote raced in, the tx
reverts, the note is squashed with it, and the client retries with the fresh
amount. Authorship needs no explicit check — `message_id` is recomputed from
the *caller's* pseudonym + nonce, so you can only target pots you could have
authored (test: `test_sweep_not_author_fails`). The post `nonce` was added to
the `MessagePosted` event so authors can recover it (public info anyway —
`message_id` is already public). Partial notes remain the polish upgrade.

**Try it right now**: the local network (`aztec start --local-network`) and the
app dev server are still running — open **http://localhost:5179**, pick a
handle, post something. Full reproduce from scratch: start the network,
`npm run deploy`, `npm run dev`. E2E: `npm run test:e2e` (screenshot of the
live app: docs/screenshot.png).

## Session Jul 12 — H3 gating, trustless L1 anchor, the UX wall, testnet prep

Work order from grego: (1) H3 — local faucet, claim-gated registration on real
networks; (2) surface everything that was plumbed but not in the UI; (3) answer
the L1-header question and implement the trustless path if possible; (4) fix
the double note-read (mid-session catch); (5) identify what's missing for
testnet.

### Claim-gated registration (H3) — ✅

- `voiceConfig(network)` in deploy.ts: local → `register_grant: 100`,
  everything else → `0`. The contract turns that into the gate: `register`
  asserts `register_grant > 0` ("Registration requires a claim").
- New entrypoint **`register_with_claim(user, name, claim_type, claim_value,
  secret)`**: same pluggable verifier dispatch as `claim` (setup phase), then
  top-of-stack + fee-payer + end_setup, then — all revertible, all atomic with
  the public name-uniqueness check — the one-pseudonym nullifier, the claim
  nullifier, the ProfileNote, one BalanceNote of `register_grant + reward`,
  and two enqueued publics (`_register_public` + `_attach_claim`, supply
  accounted split across them). A taken name squashes *everything* including
  the claim nullifier — the user retries with the same proof. Proven by
  `register_gating.test.ts` (4/4): gate, happy path + posting off the reward,
  cross-account sybil rejection, taken-name retry.
- Sybil math: one human = one pseudonym **per claim type**. Eight claim types
  ⇒ eight pseudonyms max per fully-credentialed human, each requiring a
  distinct real-world credential. Documented as the intended bound.
- Onboarding UI is mode-aware (`isClaimGated`): gated networks show
  handle + "prove one thing about yourself" (Google/MS/Apple sign-in → prove →
  `register_with_claim`, or an ETH wallet via personal_sign). The claim reward
  funds the first posts.

### The debit double-read (grego's mid-session catch) — ✅

The review-round fix had left a non-destructive `get_notes` solvency preview
before `end_setup` plus the destructive `pop_notes` after it. Two problems:
double the note read-request constraints, and — worse — public-guard reverts
were *free* for the caller (debit squashed) while Voice still paid the fee: an
H2-style drain via dup-nonce posts / missing-message upvotes. Since **any
failed private assert aborts proof generation** (no tx exists ⇒ Voice never
sponsors it), the preview bought nothing. Now `post`/`upvote` do ONE
destructive pop + explicit solvency assert + remainder insert **in the setup
phase**: insufficiency dies at proving time; a public-guard revert (reachable
only by malicious/buggy clients — honest nonces are random, messages never
vanish) costs the caller the full price. The upvote one-shot nullifier stays
revertible (no lock-out). Accounting note (in-contract): on such a revert
`total_burned` undercounts the griefed amount — the conservative direction.
`sweep`'s historical pre-check is the one that stays: its failure mode is
public-only, so it genuinely gates sponsorship.

### Trustless L1 state anchor — ✅ implemented + proven (answers the header question)

How does an admin update the header consistently? — they don't have to
anymore. The answer to "what's the trustless path" is now running code:

- **L1**: `packages/l1/src/VoiceAnchor.sol` (~40 lines, built with forge,
  extracted artifact committed). Anyone calls `anchor(n, secretHash)`; the
  contract reads `blockhash(n)` **on-chain** — Ethereum itself enforces the
  (number, hash) binding — and sends
  `sha256_to_field(selector ‖ n ‖ hash)` to the L2 verifier via the Inbox.
  `blockhash` reaches 256 blocks back (~51 min), so anchors are posted near
  head; anyone keeps them fresh, nobody is trusted.
- **L2**: `EthStateVerifier.anchor_root(block_number, hash_hi, hash_lo,
  leaf_index)` — public, permissionless: the consume secret is the public
  constant `ANCHOR_SECRET = 1` (the L1 caller passes
  `computeSecretHash(1)`; a wrong secretHash only makes the message
  unconsumable). Init-once map `anchored_blockhashes[poseidon2(hi,lo)] =
  block_number` + a `BlockhashAnchored` event (how clients find anchors).
  `set_portal` binds the L1 anchor address once (init-once; it can't be a
  constructor arg — the L1 side needs the L2 address first).
- **In-circuit**: balance/ENS hints carry an `anchored` flag. Anchored mode
  loads the raw block-header RLP from capsule slot 4, keccaks it (the MPT
  keccak module — one more permutation among many), requires the hash to be
  anchored, and reads the stateRoot at its fixed RLP offset (the first four
  header items have fixed widths; the offsets are structurally asserted).
  `open_header` also self-checks list length. TS side reconstructs header RLP
  from `eth_getBlockByNumber` (or `debug_getRawHeader` where available) and
  **verifies keccak(header) == blockhash before shipping it** — RPC field
  drift can't produce a bad capsule.
- **Deploy**: `anchorPortal` (L1 deploy inside the action, `set_portal` as
  the returned interaction; probed via the new `get_portal` view) +
  `anchorGenesis` (first-run-only: anchor `latest-1`, wait for the message —
  warp locally, poll on testnet — relay `anchor_root`). Ran green against the
  live local network; `local.json` carries `ethAnchor`.
- **Admin attestation stays** for exactly one job: roots of chains the rollup
  does NOT settle on (`blockhash` is chain-local) — i.e. Sepolia roots on a
  local network, which is what keeps cross-chain proofs testable. The
  attest_state_root doc comment now says precisely this.
- Tests: `eth_balance_claim.test.ts` grew a "Trustless anchored root" block —
  full journey (anchor → relay → fresh user proves ≥100 ETH from the header,
  no attestation anywhere) + rejection of a never-anchored header. 6/6.
- **Remaining trust/ops notes**: anchored hashes never expire (an old-but-real
  state can be proven; same class as before, now without the "fake root"
  risk); relaying `anchor_root` needs a fee-paying account (ops: admin cron —
  or a future Voice-sponsored `anchor_root` wrapper); the UI balance claim
  uses the latest anchored block, so wallets funded after it must wait for
  the next anchor.

### Top-up — ✅ proven + surfaced

`topup` had never been executed. Now: `topup.test.ts` bridges FJ on the
in-process network's anvil (portal manager), waits for the message (evm time
nudges + L2 activity), and the sponsored self-paying `topup` mints
`amount / wei_per_db` dB — balance ✓, reserve grows ✓, supply ✓. In the UI, a
top-up card appears whenever the balance can't cover a post: local networks
bridge with the well-known anvil dev key (zero-setup dev loop); real networks
go through an EIP-6963 wallet (faucet-mint path on testnet). Browser message
wait uses the node's debug `warpL2TimeAtLeastBy` locally, plain polling
elsewhere.

### The UX wall — ✅ (from REVIEW.md's product-gap list)

- **Claims hub** ("Verify & earn"): every registry claim with reward + state.
  Google/Microsoft/Apple share one provider-parameterized pipeline
  (`org_claim.ts`: per-provider circuit import, `shaPrecomputeTillKeys`
  filtered to claims the token actually carries — the MS/Apple witness fix
  that was already in scripts but missing in the browser twin). ETH address =
  EIP-6963 discovery + personal_sign + 128-byte-field capsule. ETH balance =
  threshold input + anchored-header proof, entirely in-browser (the fixture
  module is imported straight from scripts/ — same code path the tests prove).
  ENS renders "soon" (browser flow needs a real registry on the rollup's L1).
  Mock country/age18 rows appear on local only.
- **Deployment JSON** now carries all verifier addresses, per-provider OIDC
  config (`GOOGLE_CLIENT_ID` / `MS_CLIENT_ID` / `APPLE_CLIENT_ID` on real
  networks; the stub plays all three locally), the claim registry
  (type/name/reward/kind), `ethAnchor` + `ethRpcUrl`. The app is fully
  registry-driven — adding a claim type is a deploy.ts change.
- **Account backup/export**: header "⎘ backup" (clipboard + download
  fallback), import on the onboarding card. The localStorage-only key is now
  disclosed instead of silent.
- **Errors humanized** (`errors.ts`): contract asserts → actionable copy
  ("that handle is taken", "not enough dB", "someone upvoted while
  collecting — retry"…), full trace to the console. Upvote/sweep errors render
  on the post they happened on; claim errors in the hub row; composer errors
  under the composer.
- **Feed polish**: relative wall-clock timestamps from block headers
  (`getBlockData`, cached; block # + tx hash in the tooltip), author badges
  for every claim kind (🏢 domain, ⟠ address/balance/ENS, 📍 country, 18+),
  attributed-upvote labels for any claim type, upvoted-✓ state that doesn't
  hide in a tooltip, clickable authors → single-pseudonym view ("showing one
  voice"), a dB-economy footer, flex-wrap + 480px media query, focus-visible
  rings, labels/aria/roles on the interactive surface.
- e2e updated expectations: none — the suite's testids/copy were kept stable
  (`verify-work-button` lives on the Google row now).

### Testnet readiness — what's still missing (the honest list)

Ordered by blocking-ness:

1. **OIDC client IDs + origins** — register a Google OAuth client (and
   optionally MS/Apple) for the hosted app origin; set `GOOGLE_CLIENT_ID`
   (+`MS_CLIENT_ID`, `APPLE_CLIENT_ID`) at deploy. Verify Google's JWKS
   endpoint sends CORS + CORP headers compatible with COOP/COEP (trap #2 from
   the org-claim session) — else proxy the JWKS fetch.
2. **Apple response_mode** — real Apple requires `form_post` when the email
   scope is requested; the static callback can't receive a POST. Either a
   tiny redirect worker or drop the email scope (loses `email_verified` — the
   account_jwt circuit asserts it). Until then Apple is local-stub-only.
3. **JWKS rotation ops** — keys are attested init-once; Google rotates. Needs
   a keeper (cron re-running deploy's key steps: `googleKey_*` actions are
   idempotent) and, eventually, key *expiry* on-chain (same class as M1).
4. **Anchor keeper** — someone must call `VoiceAnchor.anchor` + relay
   `anchor_root` periodically for fresh balance proofs (deploy does one at
   bootstrap). A cron with a funded L1+L2 key does; a Voice-sponsored relay
   entrypoint would decentralize it.
5. **M1 config immutability** — `register_grant`/prices can't be tuned
   without redeploy (needs `DelayedPublicMutable`). Accept for testnet;
   blocks mainnet.
6. **Reserve monitoring** — `get_supply` + Voice's public FJ balance give the
   solvency ratio; nothing watches it yet. The fee-drain surface is now
   bounded (every sponsored path either proves solvency in private or
   pre-checks against historical state), but priority-fee games
   (`max_fees_per_gas` is sender-chosen) remain unquantified.
7. **deploy:testnet dry run** — the script path is written but unexercised:
   needs `VOICE_SECRET`, `VOICE_ADMIN_SECRET`, `L1_FUNDER_KEY` (Sepolia ETH),
   fee-juice bridging for the deployer, and ~15 publish/action waves. Expect
   sequencer-pacing issues the local net doesn't show.
8. **ENS in the browser** — verifier + tests are done (mock registry); the
   browser flow needs the real Sepolia/mainnet registry and a fresh-enough
   anchor. Post-testnet.
9. **zkpassport country/age** — still gated on a bb5-aligned circuits release
   from their side (see docs/zkpassport-integration.md); the mock verifier
   stays local-only, so testnet ships without country/age18 claims.
10. **Known accepted risks** — JWT `iss`/`aud`/`exp` unconstrained (nonce
    binds the token; revisit before non-big-3 issuers); anchored roots don't
    expire; attribution anonymity-set size hint (L2) still unbuilt;
    `MAX_NOTES_PER_CHARGE = 4` note fragmentation (mitigated by top-up/sweep
    merging).

### State after this session

**9 TXE · 44 integration (10 suites) · 3 e2e** (new: `topup.spec.ts` — the
browser bridges on L1 with the dev key, waits out the message via the node's
debug time-warp, and the self-paying mint lands: 100 → 150 dB in 23s) — all
green. Local network
redeployed (new contract classes, anchor bootstrapped, reserve funded); app
typechecks + builds. New moving parts: `packages/l1` (forge project +
committed artifact), `scripts/anchor.ts`, `register_gating.test.ts`,
`topup.test.ts`, Claims/TopUp components, provider-parameterized claim
pipeline, humanized errors, deployment-registry-driven UI.

**Frontend notes**: `voice_client.ts` follows private-voting's client shape but
all writes go through the sponsored `NO_FROM` recipe; the feed is built purely
from public events (`Registered` for the pseudonym directory, `MessagePosted`,
`Upvoted` aggregated client-side); my-upvotes tracked in localStorage (the
nullifier is private, so the chain can't tell us). Unregistered visitors see
the feed read-only. Port 5179 (5173–5175 collide with aztec-kit's dev
servers — the e2e initially grabbed the bridge app's server and failed
hilariously).

**Integration proof points** (test/integration/voice.test.ts): a *completely
unfunded* user (no fee juice, no deployed account) registers, posts, and
upvotes via `send({ from: NO_FROM, sendMessagesAs: user, additionalScopes:
[user, voice] })` — Voice, pre-funded at genesis via the deterministic-address
trick, pays every fee. Content round-trips through public `MessagePosted`
events (the serverless feed works). Double-upvote rejected at the network
level ("Nullifier collision"). Supply counters exact. The wallet's default gas
estimation handled the sponsored entrypoints without explicit gasSettings.

## Session Jul 12 (cont.) — M1 config, IVerifier, admin dashboard, glossary, security round

Grego's follow-up: DelayedPublicMutable config for the admin, an admin
dashboard, a README glossary, abstract the verifier dispatch into an IVerifier
interface, and a comprehensive review.

### M1 — config is now DelayedPublicMutable ✅

`config` moved from `PublicImmutable<Config>` to
`DelayedPublicMutable<Config, CONFIG_INITIAL_DELAY_S(=0)>`. The bootstrap idiom
(worth knowing): the constructor `schedule_value_change(config)` at the
declared initial delay 0 (so the first value matures in the deploy block — no
dead window where reads see a zeroed config), then `schedule_delay_change(
CONFIG_DELAY_S = MAX_TX_LIFETIME)`. Delay *increases* apply immediately;
*decreases* wait — and no entrypoint other than the constructor ever schedules
a delay change, so post-deploy the delay is permanently 1 day and can't be
shortened. `set_config` (admin-only, + bounds asserts) schedules economics
changes behind that delay. All entrypoints read via `get_current_value()`
(private-constrained against historical state; sets the tx expiration at the
protocol max — the privacy-optimal choice). New views: `get_config`,
`get_scheduled_config`, `get_reward`, `get_admin`. rc.2 gotcha: the generic
delay literal must be a typed `u64` global (`CONFIG_INITIAL_DELAY_S`), not an
inline `0` (which infers `u32` → "numeric generic is not of type u64").

### IVerifier — the dispatch is a typed interface now ✅

New `packages/contracts/verifiers/iverifier` crate: an interface-only contract
(the protocol's `fee_juice_interface` idiom). Voice depends on it and dispatches
`self.call(IVerifier::at(config.verifier).verify(user, claim_type, claim_value,
secret))` in both `claim` and `register_with_claim`, replacing the hand-rolled
`FunctionSelector::from_signature(...) + call_private_function` in each. Same
selector, same trust (the security review confirmed it adds nothing). **bb
gotcha**: the stub body must be a plain `[0,0,0]` — an `assert(false)` makes a
statically-unsatisfiable circuit that crashes bb's VK generation. No
compile-time conformance links the interface to implementers (cross-contract
dispatch is address+selector), so a signature change must be mirrored in every
verifier by hand — documented in the crate.

### Admin dashboard ✅

`#admin` hash route. **Monitoring is permissionless** (`fetchStats` reads public
views + events): the sponsorship reserve (Voice's public FJ) vs the *implied
liability* (circulating dB × wei_per_db) and a coverage ratio, minted/burned
supply, per-claim-type registry status, latest anchored L1 block. **Actions
unlock** by pasting `VOICE_ADMIN_SECRET`: the dashboard re-derives the same
initializerless Schnorr admin account (secret + the universal salt, now written
into the deployment JSON) in the browser wallet and checks its address against
`get_admin()` — then schedule a config change, refresh a provider's JWKS keys
(rotation ops), attest a cross-chain state root, or dev-grant dB. Admin txs are
NOT Voice-sponsored (plain admin calls; SponsoredFPC pays on local). e2e
(`admin.spec.ts`): monitoring loads, wrong secret rejected, correct secret
reveals the config scheduler. **PXE note carries over**: the dashboard's claim
status uses `get_reward` view probes but everything event-shaped reads the node
directly (the embedded PXE serializes jobs).

### README glossary ✅

Added because terms were used loosely across contract/tests/app. Defines dB,
pseudonym vs account, registration/claim/verifier/unique_id, capsule, sponsored
tx + setup-vs-revertible phase, upvote/attribution/sweep, top-up/reserve/
liability, config (delayed), anchor vs attested root, JWKS attestation, supply
counters — plus the OIDC/OrgVerifier/org_jwt/"Workplace" naming-overload map.

### Comprehensive 4-lens review (security/correctness/architecture) + fixes ✅

Ran three review agents on the round-3 diff. **Correctness: clean, no bugs** —
it verified from first principles that `sha256_to_field` (Noir) equals Solidity
`uint256(sha256(...)) >> 8` (the anchor content binding), plus all the header
RLP offsets, limb conventions, and the DPM bootstrap. Security + architecture
findings, **all fixed** (details + severities in REVIEW.md round 3):

- **S1 (high)** — `sweep` gated on `historical_earnings != 0` not `== amount`:
  anyone with one earning pot could spam `sweep(nonce, wrong_amount)` and drain
  the reserve (loose pre-check passes → Voice pays → `_sweep_public` reverts
  after `end_setup`). Fixed: pre-check is now `== amount`, so a wrong amount
  fails the *private* assert (no tx, no sponsorship). This was the grego-style
  "any failed private assert aborts proving" principle not yet applied to the
  historical-read entrypoints — the same class as the earlier post/upvote debit
  fix.
- **S2 (high)** — `register`/`register_with_claim` had no setup-phase cost; a
  **taken name** reverts only in `_register_public`. On real networks an
  attacker reuses one cheap eth-address binding across fresh accounts with a
  taken name for repeated sponsored reverts. Fixed: historical directory
  pre-check before `end_setup` (WithHash stores `name[0]` at the base slot →
  non-zero means taken), so a taken name fails in private; the init-once check
  stays revertible for atomicity. To grief you must *actually* take the name (a
  real one-shot registration) — the amplification is gone.
- **S3–S5 (low)** — `set_config` bounds (`author_share_bps <= 10000`,
  `wei_per_db > 0`); `topup` mints its dB note after `claim_and_end_setup` now
  (atomic with `_minted`, was setup-phase); balance threshold bounded
  (`claim_value < 1e9`) against a u128-cast wrap.
- **Architecture** — renamed `OrgVerifier.google_key*` → `signing_key*` (the
  contract is reused for MS/Apple, so the name lied in a public ABI); collapsed
  the doubled mock-reward table into `CLAIM_REGISTRY` as the single source;
  killed a dead export + magic claim-type literals (ETH flows now look types up
  via `claimTypeFor(kind)`); extracted the circuit-critical JWK-modulus→hash
  into `scripts/jwk_hash.ts` shared by deploy + admin.

New TXE tests: `test_set_config_non_admin_fails`, `test_set_config_bad_share_
fails`, `test_set_config_zero_wei_fails` (12 TXE total). Sweep/register
integration expectations updated for the new pre-check messages.

**Crash mid-session**: the PC OOM-killed during bb VK generation for
eth_state_verifier (the 8.3 MB contract needs ~6 GB for its VK). `aztec compile`
then skipped it as "no source change" (bytecode was transpiled, VK wasn't),
leaving the artifact keyless — had to `touch` the source to force VK
regeneration. Watch for this: a crashed compile looks done to the incremental
cache.

**e2e infra fix (round 3):** the whole e2e suite white-screened —
`getByTestId('handle-input')` never appeared, no page snapshot. A browser
diagnostic proved the app itself renders onboarding in ~6 s (connecting →
syncing → "Claim your voice"), so it wasn't the app. The trace showed
`net::ERR_INSUFFICIENT_RESOURCES`: Vite's **dev server** serves the Aztec
dependency graph as thousands of individual ES-module requests, and the test
browser hit Chromium's internal resource cap (round-3 pushed it over by adding
`@aztec/noir-contracts.js` to the graph via the admin client). Fix:
`playwright.config.ts` now serves the **production build** (`vite build` +
`vite preview`, COOP/COEP already wired in the vite `preview` block) — a
handful of bundled chunks instead of thousands of requests. Also made the
admin client (and its heavy `@aztec/noir-contracts.js` import) **lazy-loaded**
from `voice_client` so the main bundle stays lean and only pulls it when the
dashboard opens. (This is the standard way to e2e a large Vite/Aztec app; dev
mode passing before was margin, not correctness.)

**State after round 3: 12 TXE · 44 integration · 4 e2e — all green** (e2e on
the production preview build: admin dashboard 11s, org claim w/ in-browser
proving 51s, top-up 19s, core loop 34s). Contracts recompiled + artifacts
regenerated; local network restarted, Voice redeployed (new class, anchor
bootstrapped, reserve funded). New e2e spec: `admin.spec.ts`.

## Session Jul 12 (cont.) — the action queue (UI drives txs via a persistent job queue)

Grego's ask before calling it v0: UI-driven txs via a **persistent job queue**
so actions (post, upvote…) survive navigation and page refreshes/crashes,
resume automatically, show partial progress, and (stretch) can be cancelled.

**Feasibility research first** (what's actually resumable on Aztec):
- `.send({ wait: NO_WAIT })` returns the L2 `txHash` the instant the tx is
  submitted (not after ~30s mining); `node.getTxReceipt(txHash)` works
  cross-session from just the hash — so a submitted tx resumes from the hash
  alone, no wallet/proof state.
- Proving is client-side (bb.js wasm) and **not checkpointed** — a crash
  mid-proof loses the proof, but because proving is one atomic PXE job whose
  staged note-spend is discarded on abort, **nothing hits the chain**, so
  re-running from the persisted *intent* is safe. Every resumed job still
  guards with an on-chain idempotency check (`get_author(message_id)` /
  `is_registered` / `get_earnings==0`; upvote treats a duplicate-nullifier
  rejection as success) so a lost txHash can never double-apply.
- **No fine-grained proving progress** in the base wallet. So progress is the
  coarse phases we drive ourselves.

**Progress via aztec-kit's EmbeddedWallet extension** (grego's steer): brought
over aztec-kit's `tx-progress.ts` + the `sendTx` override pattern
(`packages/embedded-wallet`). `VoiceEmbeddedWallet` (packages/app/src/aztec/
embedded_wallet.ts) subclasses `@aztec/wallets`' EmbeddedWallet and
reimplements `sendTx`'s body as explicit phases — **syncing → simulating →
proving → sending → mining → complete/error** — emitting a `TxProgressEvent`
at each with the PXE's per-circuit witgen/proving timings, and capturing the
txHash before the node submit. (Dropped aztec-kit's OPFS/encryption/inspector
store machinery — Voice uses the base default stores. The base `create` uses
`new this`, so overriding only `sendTx` suffices.) rc.2 import note: the
aztec.js contract subpath is `./contracts` (plural).

**The queue** (`job_queue.ts`): a per-tab singleton. Each user write becomes a
persisted `Job` (`voice:jobs:<account>`) with a deterministic intent (post's
`nonce` is **fixed at enqueue**, not `Fr.random()` per attempt). Jobs run FIFO
one-at-a-time (also respecting the PXE's serial-job constraint) in the
background, so the UI never blocks. On attach (connect) it loads and resumes
persisted jobs: no-txHash → idempotency-check then re-prove; has-txHash → poll
the receipt. `wait: NO_WAIT` sends return the hash for persistence;
`txProgress.runWithTxId(jobId, …)` correlates the wallet's phase events back to
the job. **Cancellation**: before submit → the job never sends (queued →
cancelled, or working → discard-on-finish); after submit → not possible (the
tx is on the network), button hidden. A dropped-from-mempool tx re-queues; a
mined-but-reverted tx surfaces as a failed job with retry.

**UI**: `JobTray` (corner panel) shows every in-flight/just-finished action
with a phase stepper, expandable phase timings, and cancel/retry/dismiss —
subscribed via `useSyncExternalStore`. The feed renders **optimistically**: a
pending post appears instantly (dashed, "sending…", deduped by message_id once
it lands); a post being upvoted flips to upvoted immediately (no count
flicker). App now **enqueues and returns** instead of the old blocking
`run()`/`busy` model — the composer clears at once and you can keep posting /
upvoting / navigating (incl. into `#admin`) while proofs run.

**Scope:** the queue drives the deterministic, fully-resumable on-chain actions
(register, post, upvote, collect). The multi-step claim/top-up flows keep their
inline progress — an OAuth popup / wallet signing / L1 bridge can't be
auto-resumed after a crash — but their final send still flows through the
progress-emitting wallet, so the tray shows them too.

**Two bugs found while validating the resume path (both fixed):**
1. `doPost` **awaited** `computeMessageId` (a PXE simulate) *before* enqueueing.
   That simulate can stall right after a proof, so on a fast post-then-reload
   the enqueue never ran and the post was never persisted → nothing to resume.
   Fix: **enqueue synchronously** (persistence must never wait on a hangable
   call); the message_id is derived lazily by the queue for idempotency + the
   optimistic feed. General rule for the queue: the durable write happens
   first, enrichment after.
2. A confirmed post briefly rendered `@unknown` when the author's `Registered`
   event hadn't been fetched yet (event queries lag/cap as the network grows).
   Fix: for your **own** posts use `profile.name` directly — we always know our
   own handle. Also tightened the optimistic dedup (drop the optimistic entry
   the instant its confirmed message_id appears, even mid-mining).

Tests: `voice.spec` (register/post/upvote/collect, now all through the queue)
green; new `queue.spec.ts` reloads the page mid-post and asserts it resumes and
lands **exactly once** (idempotency held) — **PASSED**. Diagnostic gotcha for
whoever iterates on e2e: `playwright.config` has `reuseExistingServer` on
locally, so a lingering preview server from a prior run serves a **stale
build** — kill the 5179 server before re-running after an app change. Also
watch `/tmp` (tmpfs): leftover `pxe_data-*`/`wallet_data-*` stores from
integration runs accumulate (~22 MB each) and can fill it, which crashes
`aztec start` with a foundry `EIO` during L1 deploy — `find /tmp -maxdepth 1
-name 'pxe_data-*' -delete`.

**Final state after the queue work: 12 TXE · 44 integration · 5 e2e — all
green** (e2e on the production preview build against a freshly restarted +
redeployed local network; new spec `queue.spec.ts`). App typechecks + builds.
New moving parts: `tx_progress.ts`, `embedded_wallet.ts` (phase-emitting
`VoiceEmbeddedWallet`), `job_queue.ts`, `JobTray`, the optimistic-feed merge,
and the enqueue-based App action handlers.

Nothing is committed to git yet (repo is initialized; commit when you're back,
or tell me to).

## Decisions made during the build

1. **Per-function fee entrypoints, no dispatch** (also reflected in PLAN.md §5.1).
   Voice only sponsors itself, so SubscriptionFPC's `sponsor(call)` dispatch
   indirection is unnecessary — every user-facing function bills dB and claims
   fee-payership itself. "Only pays for this app" holds by construction.

2. **Phase-guarded sponsorship** — the important one. Each entrypoint ends with:
   ```rust
   if !self.context.in_revertible_phase() {
       assert(max_possible_fee <= config.max_sponsored_fee);
       self.context.set_as_fee_payer();
       self.context.end_setup();
   }
   ```
   If the tx is still in the setup phase (the sponsored path: `from: NO_FROM`,
   Voice's function is the tx entrypoint), Voice pays and ends setup. If the
   execution is already revertible — TXE tests, or a user who brought their own
   fee payment — the fee logic steps aside while dB billing still happens.
   Found because TXE's `call_private` runs calls inside an already-revertible
   phase and a hard `end_setup()` errored with "Cannot enter the revertible
   phase twice".

3. **No top-of-stack assert for now.** SubscriptionFPC asserts
   `maybe_msg_sender == none` to prevent a malicious outer call sandwiching
   extra work into a sponsored tx. With the phase guard this matters less than
   it did (sponsorship only happens if the entrypoint runs in setup phase, and
   a normal account entrypoint starts txs in the app phase), but the sandwich
   question deserves a hard look in the hardening pass — flagged as TODO in
   M2. TXE tests call via accounts, which was the original conflict.

4. **Config is `PublicImmutable`** (readable from private without historical
   tricks; prices fixed at deploy). Admin-tunable config means redeploying for
   now; a `DelayedPublicMutable` upgrade is a later nicety.

5. **Names/content as fixed field arrays** (`[Field; 2]` pseudonym ≈ 62 chars,
   `[Field; 10]` content ≈ 310 chars, 31 bytes/field) — skipped the
   `compressed_string` dependency for v1; encoding/decoding happens in TS.

6. **Integer economics in tests**: upvote_price 2 × 7500 bps = 1 dB to author,
   1 dB burned (u128 truncation). Real deployments should use prices ≥10 so
   the split is faithful.

7. **`grant`** is a plain admin-called private function (not sponsored, admin
   pays own fee) — the dev faucet until verifier-gated claims land.
   **`register` currently mints a free grant** (config.register_grant) — fine
   on sandbox, obviously sybil-broken for real networks until claims replace it.

## Contract surface (packages/contracts/voice/src/main.nr)

- Entrypoints (private, self-sponsoring): `register(user, name)`,
  `post(user, content, parent_id, nonce)` (parent_id=0 → post, else reply),
  `upvote(user, message_id, attribution_type, attribution_value)`
  (attribution must be 0 until the claim system lands), `topup(user, amount,
  secret, leaf_index)` (bridged-FJ claim → dB mint; untested until integration),
  `grant(user, amount)` (admin faucet).
- Public (enqueued, `#[only_self]`): `_register_public` (directory init-once =
  pseudonym uniqueness), `_publish` (author map + burn + MessagePosted event),
  `_upvote_public` (count + earnings pot + burn + Upvoted event), `_minted`.
- Views: `get_balance(owner)` (utility, sums private notes),
  `get_pseudonym_id(owner)` (utility), `get_name`, `is_registered`,
  `get_upvotes`, `get_earnings`, `get_author`, `get_supply` (public).
- Events: `Registered`, `MessagePosted`, `Upvoted` — all public; the feed is
  the public event log.

## TXE coverage (packages/contracts/test/src/lib.nr — 16 tests)

register (happy, double-register nullifier, name collision), post (happy,
no-profile, insufficient balance, duplicate nonce), reply (price difference,
missing parent), upvote (happy incl. pot/burn arithmetic, double-upvote
nullifier, missing message, attribution rejected), grant (happy, non-admin).

## Iteration notes

- First compile failed only on `ConfirmedNote` unwrapping (`get_notes` returns
  wrappers; `.note.field` accesses content) — one-line fix.
- Second failure class was the phase issue → decision 2 above.
- rc.2 API notes for future reference: `Config` struct fields must be `pub` to
  be constructible from the test crate; nargo dep cache lives at
  `~/nargo/github.com/...` (no dot); TXE utility calls via
  `env.execute_utility(...)`.

## Verifier expansion — OIDC widening, token/NFT, SSH (newest)

Three new claim families, all shipped with green integration tests and no new
bb circuit where avoidable:

1. **OIDC widening (types 9–12: GitLab, Discord, Twitch, LinkedIn).** The
   `account_jwt` circuit was already a generic "verified account" proof (RS256
   `sub` + `email_verified` + `nonce`, no domain), so widening needed **zero
   new circuits** — just new `OrgVerifier` instances reusing its vk-hash + each
   provider's attested JWKS. `scripts/deploy.ts` is now data-driven over an
   `OIDC_ACCOUNT_PROVIDERS` list (adding a provider is one entry); the app's
   `deployment.ts`/`org_claim.ts`/`voice_client.ts` all key off the registry.
   The local OIDC stub already plays every provider, so all are testable.
   *`account_widening.test.ts` — 2 green (widened provider claims under its own
   type; per-instance key isolation: a proof signed by provider A's key is
   rejected by provider B's instance).*

2. **ERC-20 balance (13) + ERC-721 holder (14).** One insight collapses both to
   one code path: ERC-721 mandates `balanceOf(owner)→uint`, so "owns ≥ 1 NFT"
   is an ERC-20 "holds ≥ threshold" proof with threshold 1. Added a
   `balanceOf[signer]` storage-proof branch to `EthStateVerifier` (account proof
   → token storage root, storage proof → balance, `keccak(pad32(signer) ‖
   pad32(mapping_slot))`, signer-bound, threshold-checked); claim_value is the
   proven token address so the badge can't misname the asset. Fixture
   `fetchTokenBalanceProof` plants `balanceOf` on anvil like the ENS mock.
   *`token_claim.test.ts` — 4 green (below-threshold reject, ERC-20 badge,
   ERC-721 balanceOf≥1 badge, wrong-token reject).*

3. **GitHub SSH key ownership (15).** Self-sovereign `SshVerifier` (no inner
   circuit, EthVerifier shape), reworked 2026-07-15 to verify a **real
   `ssh-keygen -Y sign` SSHSIG** (not a raw ECDSA sig): the user signs the
   account binding `"Voice binds 0x<account>"` with `ssh-keygen -Y sign -n voice`
   using their `ecdsa-sha2-nistp256` key. The circuit rebuilds exactly what
   ssh-keygen signed — `H = sha512(message)` then
   `digest = sha256("SSHSIG" ‖ str("voice") ‖ str("") ‖ str("sha512") ‖ str(H))`
   (97-byte blob) — verifies the P-256 signature over `digest` via
   `std::ecdsa_secp256r1`, and **re-derives the `ssh-keygen -lf` fingerprint
   in-circuit** (SHA-256 of the 104-byte SSH-wire pubkey) as the per-key
   nullifier (`unique_id`). **`claim_value` is now the GitHub username** (packed,
   ≤31 bytes, right-aligned) — passed through unconstrained, publicly auditable
   via `api.github.com/users/<username>/keys` (compute each key's fingerprint,
   check the on-chain `poseidon2([15, fingerprint])` nullifier), not proven
   in-circuit. The sha512 (needed for H) comes from a **vendored** `noir-lang/
   sha512` at `packages/contracts/lib/sha512` — upstream has NO git tags and
   Nargo requires `tag` (rejects `rev`/`branch`), so vendoring is the only pin;
   validated against the SHA-512("abc") NIST vector. (`zkpassport/sha512` is the
   alternative the dropped GitVerifier referenced; noir-lang's emits benign
   under-constrained-Brillig warnings from a base4 optimisation — **re-audit
   before mainnet**.) Gotcha: Noir's P-256 verify enforces low-s, so
   `scripts/ssh_proof.ts` normalizes the parsed signature (ssh-mpint → 32-byte,
   low-s). *`ssh_claim.test.ts` — 3 green with real `ssh-keygen -Y sign` sigs
   (happy + username badge + reward, per-key sybil dedup, account-binding
   reject).* **Browser flow wired** (2026-07-15): the armored-blob parser +
   capsule packing live in browser-safe `packages/contracts/lib/ssh.ts`
   (`@voice/contracts/ssh`, re-exported by `ssh_proof.ts` so node/tests share
   one parser); `voice_client.claimSsh(armoredSig, username, onPhase?,
   registerName?)` parses, packs `stringToFields(username,1)` as claim_value,
   pre-checks the key is listed at `api.github.com/users/<u>/keys` (viem sha256
   fingerprint match; a fetch/rate-limit failure only warns), then `submitClaim`;
   `formatClaimValue` "ssh" now shows `github.com/<username>`. Claims.tsx SSH row
   un-gated with a username input + armored-signature textarea (shows the exact
   `printf 'Voice binds <addr>' … ssh-keygen -Y sign -n voice …` command). App
   typechecks + `vite build` clean; **not yet driven in-browser** (needs a live
   deploy + wallet).

   **ed25519 curve added** (2026-07-15): the common GitHub key type
   (`ssh-ed25519`) as a SEPARATE contract `SshEd25519Verifier` + claim type 16 —
   separate on purpose, because ACIR compiles both `if` branches into the circuit,
   so folding both curves into one `verify` would burden every cheap P-256 claim
   with the huge ed25519 gates. Uses `willemolding/noir-ed25519` (v0.1.0-alpha.1,
   git+tag — RFC-8032, deps `noir-bignum` v0.10.0 + `noir-edwards-bignum` +
   `zkpassport/sha512`; all tagged, no vendoring; its 6 RFC vectors pass under
   beta.22). Same SSHSIG shape; Ed25519 signs the 97-byte blob directly. Pubkey A
   and sig point R arrive DECOMPRESSED as (x,y) 120-bit bignum limbs in the
   capsule (13 fields) — the browser decompresses via `@noble/curves` (`lib/ssh.ts`
   `buildEd25519Capsule`), the circuit re-checks on-curve + signature and
   recomputes `compress(A)` for the hash/fingerprint. Circuit is large (VK-gen
   peak ~556 MiB vs P-256's ~225; integration proving ~9.5 s/claim vs ~2.3) but
   compiles + generates its VK. `voice_client.claimSsh` auto-detects the curve
   from the pasted key and routes to type 15 (ecdsa) or 16 (ed25519); the app
   shows ONE "GitHub SSH key" row (ed25519 entry filtered; hidden once earned via
   either curve).

   **RSA curve added** (2026-07-15): GitHub `ssh-rsa` keys as a third SEPARATE
   contract `SshRsaVerifier` + claim type 18, **fixed 3072-bit** (the common
   GitHub RSA size; ModBits/NumLimbs are compile-time — 2048/4096 need sibling
   contracts, the app routes by parsed modulus bits and errors clearly on
   unsupported sizes). `ssh-keygen -Y sign` with RSA emits **rsa-sha2-512** (RSA
   PKCS#1 v1.5 over `sha512(blob)`), verified in-circuit by **vendored**
   `zkpassport/noir_rsa` (`packages/contracts/lib/noir_rsa`, commit 7f77920 =
   main/v0.11.0 — vendored because only main has beta.22-compatible deps: the
   newest TAG v0.9.2 still pins sha512 v0.1.0, which fails on beta.22
   `std::wrapping_add`/`u1`; Nargo needs a `tag`, so main can't be a remote dep).
   Surprisingly CHEAP — ~5k ACIR opcodes for the modexp (e=65537 is 17 bits →
   ~17 squarings), lighter than ed25519; VK-gen peak ~300 MiB, integration
   proving ~2.8 s. Capsule = modulus ‖ Barrett `redc_param` ‖ signature as 26×
   120-bit limbs (78 fields); `redc = floor(2^(2·3072+6)/n)` computed in
   `lib/ssh.ts buildRsaCapsule` — redc is only an unconstrained hint (a wrong one
   can't forge, the in-circuit `a·b = q·n + r` constraint enforces reduction).
   Fingerprint = sha256(reconstructed `str("ssh-rsa")‖mpint(65537)‖mpint(n)`
   wire). Note: noir_rsa's PKCS#1 compare hard-asserts (doesn't return false), so
   a bad RSA sig fails as `assert(padded_sha512_hash==msg_hash)` not "Invalid
   signature" — still a rejected tx. `claimSsh` now 3-way routes (15/16/18) all
   to one github.com/<user> badge; `assertKeyListedOnGitHub` checks BOTH
   `/keys` + `/ssh_signing_keys` and shows the proven fingerprint on mismatch.
   *`ssh_claim.test.ts` — 9/9 green (all 3 curves, real `ssh-keygen -Y sign`
   sigs).* App tsc + vite build + full contracts build + deploy.ts tsc clean.
   Testnet redeploy TODO (now deploys THREE SSH verifiers).

4. **Aztec token-sale participant (19).** New `EthStateVerifier` claim type
   (2026-07-16): proves an ETH address participated in the ignition token sale —
   the same single-level `mapping(address=>uint) storage proof as ERC-20, but
   the contract + slot are PINNED (init-once `set_sale_config`, read back via
   `get_sale_hook`) to the sale **AztecAuctionHook**'s `totalPurchased` mapping,
   and the bar is `> 0` (participated; binary badge, amount stays private). The
   hook + slot differ by chain — **Sepolia** hook `0x00909344…` slot 3 (the
   testnet default; testable NOW via the trustless anchor since the sale is over
   and totalPurchased is static), **mainnet** hook `0x2DD6e0…` slot 2 (needs an
   admin-attested mainnet root + mainnet RPC). Found the hook via a bidder's
   internal call (auction→hook.validate) and validated slot 2 against 3 real
   mainnet participants (getter == slot-2 storage). App: `claimSaleParticipant`
   (mirrors `claimToken` vs the pinned hook), `formatClaimValue` "sale" →
   "🎟 Aztec token sale", a Claims "Connect wallet" row, register+verify actions;
   deploy.ts registers type 19 + `saleConfig`/`setVerifier_sale` (env
   SALE_HOOK/SALE_SLOT). *`sale_claim.test.ts` — 3 green (badge + reward,
   wrong-contract reject, wrong-slot reject).* Contract compiles, app tsc+build
   clean. **Sequencer-operator claim investigated + deferred** — membership is a
   two-level nested mapping in the shared GSE (`0xb6a3…`); needs a currently-
   active validator address (grego setting one up).

Storage-proof browser flows (ENS, ERC-20, ERC-721) stay "soon" in the UI (they
need a real L1 with the user's assets); OIDC widening is fully wired in-browser.
Contracts recompiled (eth_state_verifier VK ~9.6 GB peak; ssh_verifier light);
**12/12 TXE green**, deploy is data-driven over the extended registry.

## GitHub contribution proof — explored, then dropped (newest)

Investigated "prove you're a contributor to a particular repo" as a follow-on
to the SSH-key claim. Prototyped a full `GitVerifier` (SSHSIG git-commit
signature verified in-circuit) before concluding it isn't worth shipping.
Findings worth keeping:

- Git's `gpg.format = ssh` commit signing is **SSHSIG** (PROTOCOL.sshsig):
  `H = SHA-512(commit_payload)` (payload = the commit object minus the `gpgsig`
  header), then the signature is `ECDSA-P256(SHA-256("SSHSIG" ‖ str("git") ‖
  str("") ‖ str("sha512") ‖ str(H)))`. Confirmed empirically (a real commit's
  signature reconstructs and validates). Inner hash is **sha512** (git-hardcoded),
  outer is sha256 (the ecdsa-sha2-nistp256 algorithm hash). This is fully
  verifiable in a private function (`zkpassport/sha512` `sha512_var` +
  `BoundedVec::from_parts`, SHA-256 crate, `std::ecdsa_secp256r1`).
- A commit's signature is **public**, so it can't by itself prove key control —
  a contribution proof needs the same account-binding P-256 challenge as the
  SSH-key claim (two signatures).
- **The blocker:** a repo's history lives on GitHub, unreachable on-chain, so
  "commit C is in repo Y" can't be soundly proven without an oracle. The
  prototype bridged it with an admin/keeper attestation — but per-commit admin
  attestation isn't practical or actionable (grego's call), and the only
  trustless alternative (zkTLS of the GitHub API) is a much larger lift.

**Decision:** dropped GitVerifier. The SSH-key claim (type 15) already proves
control of a GitHub-listed key; from `github.com/<user>.keys` anyone can find
the user and audit their contributions — so "specific repo" doesn't warrant a
separate on-chain claim once the admin is off the table. Contribution as a
trustless *on-chain* fact is parked until (if ever) a zkTLS/web-proof path lands.

## UX pass + claim-set rethink (newest)

Feedback round after testing the app. Changes:

- **Job queue re-render bug (root cause).** The queue mutated jobs in place and
  `getSnapshot` returned a stable array reference, so `useSyncExternalStore`
  skipped renders until some *other* state change (the 5s feed poll) fired —
  which is why the activity tray only appeared once a job hit "mining". The
  store now hands React a freshly-cloned snapshot on every change; the tray and
  optimistic feed update the instant a job is enqueued.
- **Register UX.** Debounced (guard + the button disables immediately now that
  the store re-renders), and on submit the user is moved straight to the
  read-only feed with a "Setting up your pseudonym…" notice; the full app
  renders the moment the profile lands.
- **Layout.** Feed is now the prominent main column with a docked, collapsible
  Verify + Top-up sidebar on the right (stacks below on narrow screens).
- **Supporter pseudoclaim (type 17).** `topup` accumulates the total Fee Juice
  (wei) a pseudonym has contributed into a public badge ("🎗 funded X FJ"). Not
  verifier-backed — the contract mints it from the actually-bridged amount
  (`_add_support`, guarded on a `pseudonym_id != 0` sentinel so pre-registration
  top-ups are fine). Cumulative across top-ups. *topup.test.ts — 2 green
  (attaches = bridged FJ; accumulates across two top-ups).*

### What each claim reveals — and the account-claim cull

Framed every claim as **means → revealed fact → anonymity set → disclosure**:

| Claim | Revealed on-chain | Disclosure |
|---|---|---|
| Country / 18+ (mock) | coarse demographic | low |
| Workplace Google / MS | employer **domain** | low–med, meaningful |
| ETH balance ≥ X | a wealth tier, address hidden | low |
| ERC-20 balance ≥ X | holds token T, address hidden | low–med |
| NFT holder | holds collection C, address hidden | low–med |
| ENS name | the specific `.eth` name | high (identity-linked) |
| ETH address | a specific address → its whole history | highest (by design) |
| GitHub SSH key | key fingerprint → GitHub user (auditable) | high |
| Supporter | total FJ funded | med (reveals spend) |

The **account_jwt claims (Apple/GitLab/Discord/Twitch/LinkedIn) revealed no
fact** — only "has an account on platform X" (`claim_value = 1`, sub hashed),
i.e. weak sybil resistance. Workplace works because the *domain* is the signal;
"Apple account" is pure noise (everyone has an Apple ID). **Cut all five**
(types 5, 9–12), plus the `account_jwt` circuit, its two integration tests, and
the `OIDC_ACCOUNT_PROVIDERS` deploy machinery. Discord *server* membership would
be a real fact, but it isn't in the OIDC id_token — it needs a zkTLS proof of
the `/users/@me/guilds` API (unsigned JSON), the same class of lift parked for
GitHub contributions. OIDC is now workplace-only (Google + Microsoft).

Also: **deploy publishes concurrently now** — dropped the manual `dependsOn`
chain between verifier publishes (the runner already serializes the one shared
`OrgVerifier` class registration via `publisherByClass` and runs the rest in
parallel; the old chain was pure over-serialization). ~12 publishes now land in
2 waves instead of ~12 serial blocks.

## Session Jul 22 — zkPassport country/age claims (UNBLOCKED) + self-sovereign anchor

zkPassport shipped their v5/bb5 line, which clears **both** old blockers:
`@zkpassport/sdk@0.16.1` pins `@aztec/bb.js@5.0.0` and `zkpassport/circuits`
`main` is tagged `bb-v5.0.0` + `noir-v1.0.0-beta.22` (our exact stack, aztec
5.0.1), so `verify_proof_with_type` can finally verify their proofs; and the
circuits repo now ships a **headless mock-passport toolkit** (passport-generator
+ committed ZKR CSCA/DSC certs + `outer.test.ts`), so the verifier is testable
without a phone. Full findings + every extracted constant are in
**docs/zkpassport-integration.md → "Build status (2026-07-22)"**.

**grego's constraint mid-session:** get rid of all admin flows — the verifier is
fully **self-sovereign, zero admin functions**. Registry roots are anchored
*permissionlessly* from Ethereum, not admin-attested.

**Built + verified:**
- `packages/l1/src/RegistryAnchor.sol` + `MockRootRegistry` — permissionless
  L1→L2 anchor reading zkPassport's Ethereum `RootRegistry.latestRoot(1/2)` and
  posting both roots via the Inbox (twin of VoiceAnchor). The L2 recipient is a
  call param → no deploy-order circularity → **no admin `set_portal`**. forge
  builds; artifacts committed (`build:l1` extracts all three via
  `extract-artifacts.mjs`).
- `packages/contracts/verifiers/zkpassport_verifier/` — the no-admin verifier:
  immutable ctor `(circuit_vk_hash, service_scope, service_subscope,
  l1_registry_anchor)`, permissionless `anchor_registry_root` (init-once root
  maps), and `verify()` = root-membership + scope-pin + non-salted-nullifier +
  **bind-commitment recompute** (replay protection) + per-claim constraint
  commitment (age `Poseidon2([1,2,18,0])` / disclosed-nationality bound to
  `claim_value`) + `verify_proof_with_type(.., PROOF_TYPE_HONK_ZK=6)`. Commitments
  mirror zkpassport's Noir libs byte-exactly using the same poseidon crate.
  **`nargo compile` green.**
- `scripts/zkpassport_proof.ts` — `getZkPassportVkHash` (deploy pin), fixture
  type/loader, `buildZkPassportBlob` (capsule slot-1 layout). `@zkpassport/sdk` +
  `@zkpassport/utils` added as deps.

**Compiles + artifact committed.** `npm run build:contracts` is green and
`ZkPassportVerifier.ts` is generated. (A first "OOM" read was wrong — `bb` also
exits "code null" on a recursion-constraint assertion; the real cause was the ZK
proof size: **458**, not 508. VK-gen peaks < 500 MiB.)

**Still needed: a test fixture** — a real `outer_count_5` proof. Easiest path:
`node scripts/zkpassport_fixture.ts age` / `… nationality` drives the SDK
(`mode:"compressed", devMode:true`), prints a link to open in the ZKPassport app
(dev-mode mock passport), and writes `test/integration/fixtures/zkpassport-*.json`.
Fully-headless CI path (adapt `zkpassport/circuits` `outer.test.ts`) also documented.

**Remaining (mechanical mirrors, unrunnable here without the artifact/fixture),
fully specified in the integration doc:** deploy wiring, `zkpassport_claim.ts`
(browser SDK QR flow), `voice_client` methods + capsule builder, UI
(deployment.ts kind, Claims.tsx, App.tsx), and the two integration tests.

## Session — productionization pass (claim cull, balance floor, admin cleanup)

grego's productionization order: (1) drop the ETH-address claim; (2) floor the
ETH-balance claim; (3) follow the zkPassport/EthStateVerifier lead and make the
"update" mechanisms permissionless + incentivized, removing removable admin paths.

**1. ETH-address claim (type 6) removed.** An address is trivially minted, so it
gave zero sybil resistance while revealing the most (the whole on-chain history) —
same reasoning as the account-JWT cull. Deleted `verifiers/eth_verifier/` + its
artifact + workspace/package entries, the `ETH_CLAIM_TYPE` deploy wiring, the app's
eth-address claim UI + `claimEthAddress`/`registerWithEthAddress`, and
`eth_claim.test.ts`. `eth_claim.ts` stays (its EIP-6963 discovery + personal_sign
binding are shared by the balance flow).

**2. ETH-balance floored at 1 whole ETH.** `EthStateVerifier.verify` now asserts
`claim_value >= 1` (a ~0-balance address is free to create, so a sub-1-ETH badge is
no signal). UI threshold min = 1. New integration test asserts the sub-1-ETH reject.

**3. Admin cleanup + uniform anchor pattern.** After a couple of rounds with grego,
the settled disposition:
- **EthStateVerifier is now admin-free of attestation:** `attest_state_root` /
  `has_state_root` / the `attested_roots` map are gone, and the `anchored` capsule
  flag with them — **every** state proof is trustless-anchored (open the block
  header against a `VoiceAnchor`-anchored blockhash). `blockhash` is chain-local, so
  there is no cross-chain path (the residual admin trust vector is removed, at the
  cost of cross-chain proofs). `set_sale_config` → immutable ctor args
  (`sale_hook`/`sale_slot`); `set_portal` stays (the one deploy-circularity bind).
- **`Voice.grant` removed** — the admin's only arbitrary-mint (inflation) power.
  Kept: `set_config` (delayed governance), `set_verifier` (init-once curation, can't
  rug existing claims), `admin`.
- **ZkPassportVerifier reverted to `set_portal` mode** (grego: the no-admin
  call-param/immutable-ctor design "seems super complex now"). `RegistryAnchor.sol`
  bakes its L2 recipient again (twin of `VoiceAnchor`); the verifier binds it once
  via admin `set_portal`; deploy drops the pre-deploy `ensureRegistryAnchor` hack for
  an `anchorPortal`-style step. Both anchor pairs are now the identical, simpler shape.
- **Incentivized registry-root relay added:** `Voice.reward_registry_anchor` — a
  Voice-sponsored, permissionless, bounty-paid relay of `anchor_registry_root`,
  cloning `reward_anchor` (per-(pseudonym,epoch,slot) rate limit + per-root-pair
  bounty nullifier). So **both** anchor families are permissionless *and* incentivized.
- OrgVerifier's JWKS `add_signing_key` stays (a keeper) — there's no on-chain JWKS
  source to make it permissionless without zkTLS; grego chose to keep the workplace
  claims with that one conceded trusted path.

**Resulting admin surface:** Voice `{set_config, set_verifier}`; EthStateVerifier
`{set_portal}`; ZkPassportVerifier `{set_portal}`; OrgVerifier `{add_signing_key}`.
Rule: deploy-circularity (portal↔anchor) → admin init-once `set_portal`; everything
non-circular → immutable ctor arg; attestation (real trust) → gone.

**Verification:** `build:l1` green (VoiceAnchor + reverted RegistryAnchor +
MockRootRegistry). `build:contracts` green (all verifiers compile + VK-gen; artifacts
regenerated — `Voice.ts` has `reward_registry_anchor`, no `grant`; `EthVerifier.ts`
gone). App `tsc --noEmit` clean; root `tsc --noEmit` (scripts + integration tests)
clean. **TXE 10/10** (was 12 — the two `grant` tests removed). Integration tests
reworked to anchored-only via a shared `eth_anchor_helper.ts` (extracted from the
proven balance flow); `eth_balance_realproof.test.ts` converted from an
attested-Sepolia proof to an anvil-anchored one (survives); new
`registry_anchor_reward.test.ts` exercises `reward_registry_anchor` (bounty + rate
limit) with a MockRootRegistry (no passport fixture needed). The heavy MPT-proving
integration suites (balance/ens/token/sale/realproof/registry-anchor) follow the
proven anchored pattern + typecheck, but a full `npm run test:integration` run (real
proving, ~tens of minutes) still needs to be exercised on a redeploy.
