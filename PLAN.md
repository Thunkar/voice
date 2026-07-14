# Voice — Architecture & Implementation Plan

> A fully decentralized, serverless social network on Aztec. You either pay with
> currency or you pay with your data — Voice makes that trade explicit,
> consensual, and zero-knowledge.

**Product recap.** Users post short messages (old-Twitter style) under a
pseudonym that carries *only* the claims they have chosen to reveal
("@thunkar · 🇪🇸 · works at aztec-labs.com · 18+"). Pseudonyms are first-class,
embedded in the app: every post, upvote, and balance is attributed to a
readable, unique handle. Revealing a claim via a ZK proof earns app currency;
currency is spent to post and **earned back through upvotes** — good content is
the third way to earn, alongside data and money. Top-ups deposit Fee Juice. The
app contract doubles as the FPC: it sponsors gas for its own functions only.

---

## 1. Currency: **Decibel (dB)**

Recommendation: **Decibel**, displayed as **dB** — the unit of loudness. Points
literally measure how loud you can be: "posting costs 10 dB",
"@thunkar earned 45 dB from upvotes". Thematically exact for Voice, no
namespace collisions that matter.

~~VOX~~ is **ruled out** (Spanish far-right party). Other candidates if Decibel
doesn't stick: *Phon* (perceptual loudness unit), *Timbre*, *Echo* (weak —
Amazon collision).

**Decisions locked in:**
- **Balances are private** (BalanceNote pattern) — settled after exploring
  public balances. The killer feature this buys: **anonymous, claim-attributed
  upvotes** ("someone from 🇪🇸 liked this") — the upvote proves a chosen claim
  about the upvoter via a private historical read of public claims state,
  without revealing the pseudonym. Private notes also restore pre-payment
  balance checks in-circuit, deleting the public-balance double-spend griefing
  surface entirely. Economics stay auditable through **public aggregate
  counters** (`total_minted`/`total_burned`) and public per-message earnings
  pots.
- **No free transfer function.** The only value-moving edge between users is
  the upvote (§6). This keeps a secondary market for identity-derived dB
  awkward-by-design without forbidding value flow entirely.
- **Upvote credits flow through public per-message earnings pots** (the
  upvoter cannot mint a note for an author whose address is secret): upvote
  does `earnings[message_id] += R` publicly; the author later sweeps pots into
  private notes via a partial-note finalize (AMM pattern). The wallet
  auto-attaches sweeps to the user's next action, so no extra tx in practice.

## 2. What the investigation established

### From `aztec-kit` (pinned `v5.0.0-nightly.20260710`, private registry)

- **`SubscriptionFPC`** (`packages/contracts/aztec/noir/subscription-fpc/src/main.nr`)
  is the canonical answer to "FPC must only pay for this app's txs":
  - Sponsored functions are registered as `config_id = poseidon2([app_address, function_selector, index])`.
  - The user-facing entrypoints (`subscribe`/`sponsor`) assert **top of stack**
    (`maybe_msg_sender() == none`), recompute `config_id` from the *actual
    dispatched `FunctionCall`*, require a matching note, enforce
    `assert_fee_within_max(gas_settings, max_fee)` **in private**, then
    `set_as_fee_payer()` + `end_setup()` and dispatch via an internal
    `_call_sponsored_fn`.
  - `calibrate()` = admin-authwit-gated, simulation-only gas measurement.
  - TS helper layer: `packages/contracts/aztec/lib/{subscription-fpc.ts,fpc-gas-constants.ts}` —
    sponsored sends use `from: NO_FROM`, `sendMessagesAs: user`,
    `additionalScopes: [user, fpc]`, gas limits = calibrated gas + fixed FPC overhead,
    and critically the embedded wallet sets `setEstimatedGasPadding(0)`.
- **Deploy framework** (`packages/common/src/deploy/`): declarative, idempotent,
  resumable ("terraform for Aztec"). **Testing framework**
  (`packages/common/src/testing/`): in-process local network (`setupLocalNetwork`,
  anvil + inline `AztecNodeService` + automine) and CLI mode for e2e.
  **Bridging** (`src/bridging/`), **fees** (P75 calibration), **node** factory,
  **`aztecVitePlugin`** (COOP/COEP + wasm/worker handling).
- **Embedded wallet** (`packages/embedded-wallet/`): initializerless Schnorr
  accounts (usable without a deploy tx), OPFS/IndexedDB storage, optional
  encryption at rest, tx progress events.
- **e2e**: Playwright with a 5-project dependency chain and incremental
  `.state/` checkpoints.

### From `aztec-private-voting` (pinned public `v5.0.0-rc.2`)

- **The vendoring pattern to replicate**: `lib/aztec-kit/{deploy,testing,bridging,node}`
  copied verbatim from aztec-kit's `packages/common/src`, no package.json, wired via
  relative imports + root `tsconfig.json` `include`. Documented as
  "delete once upstreamed".
- **Frontend is exactly our stack**: Vite 8 + React 18.3 + **vanilla-extract**
  (theme tokens in `theme.css.ts`, `X.tsx`+`X.css.ts` pairs). No state library —
  hooks + a connection reducer with a module-scope promise cache
  (StrictMode-safe) in `src/connection.ts`.
- **`voting_client.ts`** is the canonical client class: EmbeddedWallet with
  `proverEnabled: realProofs` from `getNodeInfo()`, `createSchnorrInitializerlessAccount`
  persisted in localStorage, published-contract registration via `node.getContract`
  vs deterministic re-derivation via `getContractInstanceFromInstantiationParams`,
  `BatchCall` reads, `getPublicEvents` feed + `getPrivateEvents` personal history,
  lazy `import()` of contract artifacts.
- **`PrivateFeeJuice`** FPC: `fee_entrypoint()` and
  `fee_entrypoint_with_topup(amount, secret, leaf_index)` claiming bridged FJ via
  `FeeJuice::at(FEE_JUICE_ADDRESS).claim_and_end_setup(...)`.
- **`SingleUseClaim`** pattern in the voting contract: private one-shot claim →
  deterministic nullifier, "duplicate siloed nullifier" on reuse.
- Three test tiers: Noir TXE crate (`aztec test`), vitest integration on the
  in-process network, Playwright (stubbed).
- Deploy: `scripts/deploy.ts` declarative spec → writes
  `packages/app/src/deployments/{local,testnet}.json` manifests consumed by the
  frontend via `import.meta.glob`.

### Proof verification

- **Neither repo verifies external proofs inside Aztec.nr today** — Voice will
  be first. The zkpassport integration that exists in the stack is L1 Solidity
  (`ZKPassportVerifier.sol`, used for the testnet-faucet personhood gate).
- The documented in-contract pattern (Aztec docs "recursive verification"
  tutorial): `verify_honk_proof(verification_key, proof, public_inputs, vk_hash)`
  from the `bb_proof_verification` library (wrapping stdlib
  `verify_proof_with_type` with `proof_type = HONK/HONK_ZK`).
  `UltraHonkVerificationKey` ≈ 115 fields (passed by the prover, hashed and
  checked against a stored `vk_hash`), `UltraHonkZKProof` ≈ 508 fields. Works in
  **private functions** — the verification is proven client-side.
- **ZKPassport verification is ~20k gates — cheap.** In-browser proving of
  claim txs is a non-issue; claims are ordinary UX, not a "ceremony".
- **ZKPassport** (in-house at Aztec Labs): params shape already in
  `@aztec/stdlib` (`ZkPassportProofParams`: `vkeyHash`, `proof`,
  `publicInputs: Fr[]`, `committedInputs`, `domain`, `scope`). Proofs expose a
  **unique `identifier` scoped by (domain, scope)** — the anti-reuse nullifier
  seed (§7).
- **StealthNote** (github.com/saleel/stealthnote, MIT): Noir circuit verifying
  the RSA signature of a Google Workspace JWT against Google's JWKS key,
  exposing the email **domain** as public output and binding an ephemeral key
  via the JWT nonce. We fork the circuit, rebind the nonce to our user, and
  verify its proof in-contract. Google rotates JWKS ⇒ the org verifier needs an
  **admin-updatable pubkey-hash registry**.

## 3. Version decision

**Pin everything to the public `v5.0.0-rc.2` line** (same as
aztec-private-voting, whose vendored kit copy is already aligned to it), and
adopt private-voting's `scripts/update.ts` bumper so moving to `rc.3`/stable is
one command. aztec-kit proper is on a private nightly + private registry —
fine for reading patterns, wrong as a dependency base for an app meant to be
public. The SubscriptionFPC gating logic ports to rc.2 with at most minor macro
adjustments (both are v5 `#[external(...)]` style).

Toolchain: Node 24 (`.nvmrc`), `.aztecrc` = `5.0.0-rc.2` at root **and**
duplicated in `packages/contracts/` (known `aztec-up` cwd bug), npm workspaces
(not yarn — follow private-voting).

## 4. Repo layout

```
voice/
├── PLAN.md                     # this file
├── CLAUDE.md = AGENTS.md       # conventions (duplicated, private-voting style)
├── .aztecrc  .nvmrc  tsconfig.json  package.json   # npm workspaces
├── lib/aztec-kit/              # vendored verbatim from aztec-private-voting's copy
│   ├── deploy/  testing/  bridging/  node/         # (upstream-bound; delete when upstreamed)
├── packages/
│   ├── contracts/              # Nargo workspace + npm pkg @voice/contracts
│   │   ├── Nargo.toml          # members: voice, verifiers/*, test
│   │   ├── voice/              # THE contract: app + FPC + dB ledger
│   │   ├── verifiers/
│   │   │   ├── mock_verifier/  # trivial circuit — proves the plumbing first
│   │   │   ├── age_verifier/       # zkpassport ≥18
│   │   │   ├── country_verifier/   # zkpassport nationality
│   │   │   └── org_verifier/       # stealthnote-style Google JWT domain
│   │   ├── circuits/           # non-contract Noir circuits (org JWT circuit, mock circuit)
│   │   ├── test/               # TXE test crate (private-voting pattern)
│   │   └── artifacts/          # committed codegen output
│   └── app/                    # Vite 8 + React 18 + vanilla-extract
│       └── src/
│           ├── aztec/          # voice_client.ts, fee payment methods, deployments loader
│           ├── theme.css.ts    # tokens
│           └── components/     # Feed, Composer, Profile, ClaimWizard, TopUpModal, …
├── scripts/                    # deploy.ts (declarative spec), update.ts (version bump)
└── test/integration/           # vitest on in-process local network
```

## 5. Contract design

### 5.1 `Voice` — one contract, three roles (app + FPC + ledger)

**Storage**

```rust
admin:      PublicImmutable<AztecAddress>,
config:     PublicMutable<Config>,                       // prices, rewards, FJ→dB rate, upvote split
// pluggable verifier registry: claim_type => (verifier address, dB reward)
verifiers:  Map<Field, PublicMutable<VerifierConfig>>,
// dB ledger — PRIVATE notes per account (never public, never per pseudonym)
balances:   Owned<PrivateSet<BalanceNote>>,              // BalanceNote { balance: u128 }
// pseudonym ownership (private) + public directory — pseudonyms are first-class
profiles:   Owned<PrivateSet<ProfileNote>>,              // ProfileNote { pseudonym_id }
directory:  Map<Field /*pseudonym_id*/, PublicImmutable<CompressedString>>, // init-once = uniqueness
claims:     Map<Field /*pseudonym_id*/, Map<Field /*claim_type*/, PublicMutable<Field>>>,
upvotes:    Map<Field /*message_id*/, PublicMutable<u64>>,
earnings:   Map<Field /*message_id*/, PublicMutable<u128>>,   // upvote credits await author sweep
upvote_claims: Map<Field /*message_id*/, Owned<SingleUseClaim>>, // one upvote per msg per account
total_minted: PublicMutable<u128>,  total_burned: PublicMutable<u128>,  // public supply audit
```

**The FPC face — every app function is its own fee entrypoint.** A
simplification found during build planning: SubscriptionFPC needs
`sponsor(call)` dispatch because it sponsors *other* apps' functions. Voice
only sponsors itself — so the dispatch indirection is unnecessary. Each
user-facing function (`post`, `upvote`, `topup`, …) is a private, top-of-stack
entrypoint (`from: NO_FROM`, `msg_sender == none`) that bills dB from the
caller's private BalanceNotes, asserts the fee cap, sets Voice as fee payer,
ends setup, and then just *does its own logic*:

```rust
#[external("private")]
#[allow_phase_change]
fn post(user: AztecAddress, content: ..., nonce: Field) {
    assert(self.context.maybe_msg_sender() == Option::none());   // top of stack
    charge(user, POST_PRICE);        // pop BalanceNote, assert >= price, reinsert remainder
    assert_fee_within_max(...);      // in private, before Voice pays anything
    self.context.set_as_fee_payer();
    self.context.end_setup();
    // ...app logic: read ProfileNote, enqueue public MessagePosted event + burn accounting
}
```

"The FPC only pays for this app's txs" holds **by construction**: the tx's
entrypoint *is* the app function; there is nothing to dispatch and nowhere for
a foreign call to ride along. Flat dB prices are safe because 10 dB buys
exactly one post's worth of gas, never generic compute. Authentication is via
note ownership: spending `user`'s BalanceNote and reading their ProfileNote
requires `user`'s keys, which only their wallet holds (SubscriptionFPC's
proven `NO_FROM` + `sendMessagesAs: user` recipe, confirmed present in rc.2
aztec.js). Balance sufficiency is proven in-circuit before `set_as_fee_payer`,
so Voice never pays for a tx that can't settle.

Two entrypoints that don't require an existing balance (they fund it):

- `claim(claim_type, proof, vk, public_inputs, pseudonym?, user)` — earn dB by
  revealing data (§7). Credits `reward`, so the claim pays for its own gas
  budget in the economics. Cold-start path: a new user's first tx is a claim,
  optionally registering their pseudonym in the same tx.
- `topup(amount, secret, leaf_index, pseudonym?, user)` — the "pay with
  currency" path: claims a bridged L1→L2 Fee Juice deposit to the Voice
  contract via `FeeJuice::claim_and_end_setup(...)` (PrivateFeeJuice's
  `fee_entrypoint_with_topup` verbatim) and credits `amount × rate` dB.
  **This is how the FPC's fee-juice reserve grows** — paying users subsidize
  verified users. Because the top-up tx pays for itself out of the claimed FJ,
  **top-ups work even when the reserve is empty: the app can never be
  permanently bricked** — posting capacity recovers as users top up.

**The app face** — all `#[only_self]`-reachable (payment guaranteed by the
entrypoint), private where the account must stay hidden:

- `_register(user, pseudonym)`: create `ProfileNote { pseudonym_id }` for
  `user`; enqueue public init of `directory.at(pseudonym_id)` — a
  `PublicImmutable` init doubles as the uniqueness check (the voting repo's
  `start_vote` trick). Pseudonyms are the app's identity layer: unique,
  human-readable, enumerable on-chain, rendered everywhere in the UI with
  their claim badges.
- `_post(user, content)`: read ProfileNote → `pseudonym_id`,
  `message_id = poseidon2([pseudonym_id, nonce])`, enqueue public debit +
  `MessagePosted { pseudonym_id, message_id, content }` event. Content:
  `FieldCompressedString`-style bounded text (~280 chars ⇒ ~9 fields;
  `compressed_string` git dep). The **public event log is the feed** — no
  server, clients read via `getPublicEvents`. Replies/reposts: same event with
  a `parent_id` field.
- `upvote(user, message_id, attribution)`: **anonymous and claim-attributed.**
  `upvote_claims.at(message_id).at(user).claim()` (SingleUseClaim ⇒ duplicate
  nullifier on a second upvote); the optional `attribution` (claim_type +
  value) is proven in private against the upvoter's own claims via a
  historical public-state read — provable without revealing which pseudonym's
  slot was read. Public phase: `upvotes[message_id] += 1`,
  `earnings[message_id] += R`, burn accounting,
  `Upvoted { message_id, attribution }` event — "someone from 🇪🇸 liked this",
  never who. UI hints at anonymity-set size for narrow claims (small orgs).
- `sweep(user, message_nonces)`: authors collect earnings. Private phase
  proves message ownership (ProfileNote + message nonce preimage) and prepares
  a **partial note** (owner hidden); public phase zeroes the pots and
  finalizes the note with the collected amount (the AMM's
  `prepare_private_balance_increase` → finalize pattern). Reveals only
  "message X's earnings were swept" — its author was already public. The
  wallet auto-attaches sweeps to the user's next action; swept dB is spendable
  from the following tx.
- Admin (public): `set_verifier(claim_type, address, reward)`, `set_config(...)`.

**Privacy properties.** Sponsored txs enter at `Voice.sponsor` with
`from: NO_FROM` — no account contract in the call stack, fees paid by Voice, so
the public trace attributes actions to pseudonyms only. The account↔pseudonym
link exists solely in the private `ProfileNote`. Claims and balances are public
*per pseudonym* — that's the product: disclosure is the thing being traded.
Caveats to document: (a) a top-up publicly links an L1 bridge deposit to a
pseudonym — users who care should bridge from a fresh L1 wallet; (b) timing
correlation across a pseudonym's actions is inherent to public attribution.

### 5.2 The account question — resolved

**Initializerless Schnorr accounts** (both repos' pattern) + sponsor-dispatch
means users **never deploy an account and never hold fee juice**: the account
contract never executes on-chain (tx entrypoint is `Voice.sponsor`); account
keys exist to own the ProfileNote (`sendMessagesAs: user`,
`additionalScopes: [user, voice]`) and are generated in-browser by the
EmbeddedWallet, persisted in localStorage (secret + salt), exportable for
multi-device. Wallet must run `setEstimatedGasPadding(0)` — the fee-cap assert
is sized against unpadded estimates (aztec-kit's hard-won lesson).

## 6. Economics of the Decibel

Three ways to earn, two ways to spend, one sink:

```
 EARN                                SPEND                     SINK
 claim (mint, one-shot/human/type)   post: 10 dB               burned
 topup (mint, FJ-backed)             upvote: 2 dB ──┬─► 1.5 dB to author
 upvote received (transfer)                          └─► 0.5 dB burned
```

**Initial parameters** (all admin-tunable in `config`):

| Action | dB |
|---|---|
| Post | −10 |
| Reply / repost | −5 |
| Upvote (payer) | −2 |
| Upvote (author receives) | +1.5 (75% share, 25% burned) |
| Claim: age ≥ 18 | +50 |
| Claim: country | +75 |
| Claim: org (workplace) | +150 |
| Top-up | +`amount × rate` |

**The creator loop.** A post breaks even at ~7 upvotes (10 / 1.5); good
content is self-sustaining and prolific quality posters accumulate posting
capacity — attention becomes the third funding source, exactly the "pay with
currency, data, *or* quality" triangle. Spam bleeds dB with no inflow.

**Why the 25% burn.** Sybil resistance already comes from the verifiers
(§7 — one passport/one Google account per claim set) and from top-ups costing
real FJ, so the burn is **not** an anti-farming device; it's the supply sink
that offsets claim-mint inflation and makes upvote-chains lossy enough that
upvoting is a poor transfer rail (recall: no `transfer` function exists).

**Attack analysis.**
- *Self-upvoting / sybil rings*: upvoting yourself nets −0.5 dB per upvote
  (2 out, 1.5 back) plus the cost of funding each sybil pseudonym, which
  requires either a distinct human's claims or FJ. Fake popularity is
  purchasable only linearly, with real money, at a visible on-chain trail —
  same equilibrium as ad-boosted posts elsewhere, but priced honestly.
- *Claim farming*: nullifiers cap every claim type at one per human (§7).
- *FPC drain*: the entrypoint only dispatches self-calls, so dB can never buy
  generic gas. Prices are set above sponsored gas cost at the top-up rate
  (see solvency).
- *Upvote-buying out-of-band*: unpreventable, as on every network; the public
  trail at least makes it detectable.

**FPC solvency.** Every sponsored tx spends real FJ from the reserve; the
reserve's income is top-ups (plus operator seed). Claim-minted dB is
*unbacked* — it's the operator's marketing budget, spent to bootstrap the
network. Two invariants to enforce and monitor:
1. **Rate floor**: `rate` (dB per FJ) set so the FJ received per top-up dB
   exceeds the expected sponsored-gas cost of spending that dB, with margin
   (target ≥ 3×). Calibration machinery from aztec-kit
   (`calibrate` + gas constants + P75 fee stats) gives the per-selector gas
   numbers to derive this.
2. **Reserve ratio**: dashboard metric `FJ reserve / outstanding dB supply`
   (both public!). When it degrades, the operator tops the reserve, raises
   prices, or lowers claim rewards. Because supply, burns, and the reserve are
   all public state, anyone can audit the system's health.

Failure mode is graceful: an empty reserve pauses sponsored actions but
`topup` remains self-funding (§5.1), so the system always recovers.

## 7. Verifiers & claim nullifiers

### Pluggable verifier interface

Small contracts sharing one interface, called **privately** by Voice (pull
model — Voice keeps sole authority over crediting):

```rust
#[external("private")]
fn verify(vk: UltraHonkVerificationKey, proof: UltraHonkZKProof,
          public_inputs: [Field; N], binding: ClaimBinding) -> ClaimResult
// ClaimResult { claim_type: Field, claim_value: Field, unique_id: Field }
```

Each verifier stores the `vk_hash` of its accepted circuit
(`PublicImmutable`, or admin-`PublicMutable` where keys rotate), calls
`verify_honk_proof(vk, proof, public_inputs, vk_hash)`, then does the
*semantic* checks: scope/domain binding, freshness window, and **binding to
`user`** (so a proof can't be lifted and replayed by someone else).

1. **`mock_verifier`** (dev-only, built first): accepts a proof of a trivial
   Noir circuit we author. Lands the `verify_honk_proof` plumbing — VK
   generation, field encoding, codegen — and doubles as the local faucet.
2. **`age_verifier`** — zkpassport, `claim_value = 1` for ≥18.
3. **`country_verifier`** — zkpassport nationality disclosure,
   `claim_value = country code`. Shares a `zkpassport_common` base lib with
   the age verifier.
4. **`org_verifier`** — verifies our StealthNote-fork JWT circuit
   (`packages/contracts/circuits/org_jwt/`): RSA-verify Google JWT, output
   email-domain hash + sub-nullifier + user binding via nonce. Keeps an
   **admin-updatable set of Google JWKS key hashes** (rotation).
   `claim_value = domain hash`; full domain string in the public claim event
   for display.

### Multiple claims per account, none reusable — the exact guarantee

Requirement: one account/pseudonym must be able to claim **both** age and
country from the same passport, but no proof type can ever be redeemed twice
(by anyone, from any account).

Mechanism: zkpassport's `identifier` is unique per **(person, domain, scope)**.
Each verifier requests a distinct scope — `domain = "voice.app"`,
`scope = "age18"` vs `scope = "country"` — so one passport yields two
*different*, unlinkable identifiers. On a successful claim, Voice pushes the
nullifier `poseidon2([claim_type, unique_id])`:

- same passport, `age18` then `country` → two distinct nullifiers → **both
  succeed** on the same pseudonym ✓
- same passport, `age18` again — from this account, another account, or another
  pseudonym → same nullifier → "duplicate siloed nullifier" → **rejected** ✓
- the two identifiers cannot be correlated to each other off-chain
  (scope-separated) ✓

The org verifier follows the same shape with `unique_id = hash(jwt.sub,
app_scope)` — one Google identity per org claim. UX note: zkpassport supports
multi-disclosure requests, so the ClaimWizard can offer "verify age + country
in one scan" as two proofs redeemed in one or two txs.

The verifier set (passport-backed + workplace-backed claims, each one-shot per
human) **is** the sybil-resistance layer; no additional proof-of-personhood
gate is planned.

## 8. Frontend (`packages/app`)

Vite 8 + React 18 + vanilla-extract, copied structurally from private-voting:

- **Copy near-verbatim**: `vite.config.ts` (COOP/COEP headers for bb.js
  SharedArrayBuffer proving, buffer polyfill, `base: "./"`), `connection.ts`
  (reducer + StrictMode-safe promise cache), `deployment.ts`
  (`import.meta.glob` manifests), theme scaffolding.
- **`voice_client.ts`** (rename of `voting_client.ts`): connect → register
  contracts → simulate → send → query events. Adds custom `FeePaymentMethod`
  implementations (modeled on `private_fee_juice_payment.ts`):
  `SponsorPaymentMethod` (wraps `sponsor`), `ClaimPaymentMethod`,
  `TopUpPaymentMethod`. Sponsored sends follow aztec-kit's `NO_FROM` recipe.
- **Views**: Feed (public events, block-range checkpointing in localStorage —
  no indexer, no server), Composer (char counter doubles as dB price), Profile
  (pseudonym + claim badges 🇪🇸 🏢 🔞 + public dB balance + earnings from
  upvotes), ClaimWizard (zkpassport QR/mobile flow; Google sign-in → JWT →
  in-browser Noir proof for org), TopUpModal (vendored L1 bridge shim from
  private-voting's `bridge.ts`), Onboarding (pick handle + first claim/top-up
  in one flow). Handles are rendered everywhere actions appear — the pseudonym
  is the product's face.
- ZKPassport verification at ~20k gates means claim txs prove quickly
  in-browser; no special "slow path" UX needed beyond the wallet's standard
  tx-progress events.

## 9. Testing (three tiers, both repos' pattern)

1. **TXE** (`packages/contracts/test`, `aztec test`): register/post/upvote
   flows; double-upvote rejected; double-claim ⇒ "duplicate siloed nullifier";
   **age + country from one passport both succeed, repeat of either fails**;
   non-self dispatch rejected; selector whitelist; debit underflow reverts;
   upvote split arithmetic (credit + burn); admin gating.
2. **Integration** (vitest + in-process `setupLocalNetwork` from the vendored
   kit): full sponsored flows with real fee accounting — claim(mock) → post →
   upvote → author balance grows; top-up via bridged FJ; fee-cap trips
   (GrieferWallet pattern); the double-spend race (parallel txs against one
   historical balance) to characterize the griefing cost; gas-overhead pinning
   test so calibration constants don't rot.
3. **e2e** (Playwright, aztec-kit's harness as template): onboard → claim →
   post → upvote → top-up against `aztec start --local-network`, with
   `.state/` checkpoints.

## 10. Deployment

- `scripts/deploy.ts` — declarative spec on the vendored `lib/aztec-kit/deploy`
  runner: accounts (admin), fee policy (`sponsored` local / `fee-juice` +
  bridge testnet), steps: `voice` (publish) → `verifiers` (publish, wired via
  `set_verifier` actions) → `fundVoice` (bridge FJ to the contract,
  idempotency-gated on balance) → output hook writing
  `packages/app/src/deployments/{local,testnet}.json`.
- App itself: static bundle (any host that lets us set COOP/COEP headers).
- Ops: the reserve-ratio metric (§6) is just two public reads — expose it in
  the deploy script's report and in the app footer.

## 11. Reuse map

| Source | → Destination | Mode |
|---|---|---|
| private-voting `lib/aztec-kit/` (deploy/testing/bridging/node) | `lib/aztec-kit/` | vendor verbatim (rc.2-aligned already; delete when upstreamed) |
| private-voting `voting_client.ts`, `connection.ts`, `vite.config.ts`, `deployment.ts`, theme | `packages/app` | rename & adapt |
| private-voting `private_fee_juice` (topup entrypoint) | `voice` contract | pattern |
| private-voting TXE crate, vitest harness, `scripts/{deploy,update}.ts`, `.aztecrc`/CLAUDE.md scaffolding | same roles | pattern / adapt |
| aztec-kit `subscription-fpc` (gating, `assert_fee_within_max`, top-of-stack, dispatch) | `voice` contract | port logic to rc.2 |
| aztec-kit `lib/subscription-fpc.ts` + `fpc-gas-constants.ts` (NO_FROM recipe, calibration, overhead constants) | `packages/app/src/aztec` + scripts | adapt |
| aztec-kit `proof_of_password` (verify→credit→nullifier shape) | verifiers | pattern |
| aztec-kit e2e harness | `e2e/` | template (phase 5) |
| aztec-packages `compressed_string` (+ `token`/`uint_note` if needed) git deps | Nargo deps | as needed |
| StealthNote circuit (MIT) | `packages/contracts/circuits/org_jwt` | fork & rebind nonce |
| docs `bb_proof_verification` / `verify_honk_proof` | all verifiers | new code (first in these repos) |

## 12. Risks & open questions

1. **zkpassport in-contract format**: `ZkPassportProofParams` exists in
   `@aztec/stdlib` but today feeds the L1 verifier; confirm the exact
   committed-inputs layout and per-scope identifier derivation with the
   ZKPassport team (in-house) early. Gate count is a non-issue (~20k).
2. **Version churn**: rc.2 → stable will move APIs; `scripts/update.ts` +
   pinned everything mitigates. SubscriptionFPC logic port from the nightly
   needs a careful diff of `aztec-nr` APIs.
3. **Fee calibration fragility**: zero-padding + `max_fee` sizing must travel
   together (wallet ↔ contract). Pin with an overhead test.
4. **Attribution anonymity sets**: "someone from acme.com" in a 5-person org
   is thin cover. UI must surface set-size hints; users choose what to flash.
5. **Feed scalability**: client-side `getPublicEvents` scans are fine early;
   growth path is checkpointed range scans; a real indexer would violate
   "no server" — accept degradation, revisit.
6. **Content policy**: on-chain public text is forever; dB pricing is the only
   spam lever.
7. **Open**: bless "Decibel" (or pick from §1); tune §6 parameters; claim
   staleness (org claims outlive employment — suggest claims carry a timestamp
   and the UI renders age; optional re-attestation bonus later).

## 13. Milestones

- **M0 — Scaffold**: git init, workspaces, vendored `lib/aztec-kit`,
  `.aztecrc`/`.nvmrc`/tsconfig/CLAUDE.md, empty voice contract compiling +
  codegen + TXE smoke test + vitest harness booting the in-process network.
- **M1 — Voice core**: pseudonym registry, posts, upvotes with author credit +
  burn split, public dB balances, `sponsor` dispatch with selector whitelist +
  fee cap; dev faucet; TXE suite green.
- **M2 — Economics**: `topup` (bridged FJ → dB), pricing config, calibration +
  gas-overhead constants, reserve-ratio reporting, integration tests incl.
  griefer and double-spend-race cases.
- **M3 — Verifier framework**: mock circuit + `mock_verifier` end-to-end
  in-browser; verifier interface + claim nullifiers + `claim` entrypoint;
  multi-claim/no-reuse TXE tests.
- **M4 — Real verifiers**: zkpassport age + country (SDK/team coordination on
  params + scopes), org JWT circuit fork + JWKS rotation admin.
- **M5 — Frontend**: full app on local network (feed, composer, profile,
  claim wizard, top-up), then testnet deploy via `scripts/deploy.ts`.
- **M6 — Hardening**: Playwright e2e chain, reserve monitoring, docs, privacy
  caveats writeup.

M1/M2 (contracts) and the M5 frontend shell can proceed in parallel once M0
lands.
