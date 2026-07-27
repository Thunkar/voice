# Voice — agent notes

Serverless pseudonymous social network on Aztec. The `Voice` contract is app +
FPC + currency ledger in one. Read PLAN.md (architecture) and PROGRESS.md
(status + decisions) before large changes.

## Toolchain

- Aztec `5.0.1` everywhere: `.aztecrc` (root + packages/contracts — the
  duplicate is a known aztec-up cwd workaround), all `@aztec/*` npm deps, all
  aztec-nr Nargo `tag`s (`AztecProtocol/aztec-packages` only; other Noir libs
  keep their own tags). No `npm run update` script yet — bump by hand
  (`.aztecrc` ×2, the `"vX"` @aztec deps in the 3 package.json, the aztec-nr
  Nargo tags), then `npm install` + `npm run build:contracts`.
- Node 24, npm workspaces. `lib/aztec-kit` is vendored verbatim (no
  package.json; wired via relative imports + root tsconfig `include`).

## Commands

- Contracts: `npm run build:contracts` (compile + codegen; artifacts are
  committed, `target/` is not). Tests: `npm run test:contracts` (TXE).
- Integration: `npm run test:integration` (in-process network, no sandbox
  needed). E2E: local network + `npm run deploy` + `npm run test:e2e`
  (app on port 5179 during e2e; 5173-5175 collide with aztec-kit dev servers).

## Key invariants

- Every user-facing contract function is its own fee entrypoint: it
  **imperatively** asserts top-of-stack (`maybe_msg_sender().is_none()`,
  "Sponsored calls must be top of stack") then `set_as_fee_payer();
  end_setup();` — no `in_revertible_phase()` guard (that was removed in the
  imperative-phases rework; `end_setup()` itself rejects a call that isn't in
  the setup phase). Sends use `from: NO_FROM` + `sendMessagesAs` +
  `additionalScopes` — see `sponsoredOpts` in
  `packages/app/src/aztec/voice_client.ts`.
- **TXE cannot host these sponsored entrypoints**: the TXE server pre-enters
  the revertible phase for every call, so any callee that reaches
  `end_setup()` fails. Happy paths + multi-step flows live in
  `test/integration` (real phases/fees); TXE (`npm run test:contracts`) keeps
  only checks that fire before `end_setup` and non-sponsored admin fns
  (`set_config` bounds, `set_verifier` gating).
- dB billing is a **single destructive read in the setup phase** (pop +
  solvency assert + remainder insert, before `end_setup`): a failed private
  assert aborts proving — the tx never exists, so Voice can't sponsor an
  unpayable tx, and a tx that fails the *public* guards still pays (revert
  probing is never free). Don't add a non-destructive "pre-check" read on top;
  that double-reads the notes. Note deliveries use `.with_sender(user)` so
  discovery works without a wallet default sender.
- **Registration is claim-gated where `config.register_grant == 0`** (all
  non-local deploys): plain `register` asserts the grant, and
  `register_with_claim` (verifier dispatch + register + claim, atomic) is the
  only door in. Local keeps the faucet grant.
- Verifiers implement `verify(user, claim_type, claim_value, secret) ->
  [claim_type, claim_value, unique_id]` — the **IVerifier** interface crate
  (`verifiers/iverifier`, fee_juice_interface idiom). `Voice.claim` /
  `register_with_claim` dispatch via `self.call(IVerifier::at(v).verify(...))`;
  no compile-time conformance, so a signature change must be mirrored in every
  verifier (its stub body must stay a plain `[0,0,0]` — `assert(false)` crashes
  bb VK-gen). Claim nullifier: `poseidon2([claim_type, unique_id])`. Proof
  blobs arrive via capsules; the capsule LOAD scope must equal the `Capsule`
  ctor's scope arg (use `user`), or the load silently returns None.
- `config` is a `DelayedPublicMutable<Config, 0>`: constructor schedules the
  initial value at delay 0 (live immediately) then raises the delay to
  `MAX_TX_LIFETIME`. `set_config` (admin, + bounds asserts) schedules changes
  behind that 1-day delay; entrypoints read `get_current_value()`. No
  post-deploy path shortens the delay. Sponsored entrypoints that gate on
  historical public state (`sweep` exact-amount, `register*` name-taken) must
  do so with the EXACT check before `end_setup` — a loose pre-check lets
  anyone drain the reserve via sponsored public-phase reverts.
- L1 state roots for balance/ENS/token/sale proofs have **one trustless anchor**
  (admin attestation was removed): `VoiceAnchor.sol` posts `blockhash(n)` as an
  L1→L2 message; anyone relays it into `EthStateVerifier.anchor_root` (consume
  secret is the public constant 1), and every proof carries the header RLP in
  capsule slot 4 (the `anchored` capsule flag is gone — all proofs are anchored).
  Because `blockhash()` is chain-local, this reaches only the settlement chain;
  there is no cross-chain path. The **identical** pattern anchors zkPassport's
  Ethereum registry roots: `RegistryAnchor.sol` reads `RootRegistry.latestRoot(1/2)`
  on-chain and posts them to `ZkPassportVerifier.anchor_registry_root` (consume
  secret 1). Both anchor pairs bake the L2 recipient into the L1 contract and
  bind it once via an admin init-once `set_portal` (the one deploy-circularity
  accommodation — the same trust decision on both). Relaying is **incentivized**:
  Voice sponsors + pays an `ANCHOR_BOUNTY` for `reward_anchor` (state roots) and
  `reward_registry_anchor` (registry roots), rate-limited per pseudonym/epoch so
  neither can be farmed. `packages/l1` builds the Solidity side (`forge`);
  `build:l1` extracts VoiceAnchor + RegistryAnchor + MockRootRegistry via
  `extract-artifacts.mjs` (committed).
- **Local L1 writes never sign with anvil account #0.** The Aztec local network
  (`setupLocalNetwork` / `aztec start --local-network`) gives index 0 of anvil's
  default mnemonic to its sequencer publisher, its validator, AND the L1
  contract deploy, and the automine sequencer publishes an L1 tx per L2 block.
  Anything of ours signing from that account interleaves with those
  publications on one nonce sequence and anvil rejects the loser with "nonce
  too low" — this was the dominant CI flake. `withL1Lock` (`lib/aztec-kit`)
  only serializes writes inside OUR process, so it cannot help there; it is
  sufficient only because `LOCAL_L1_FUNDER_KEY` (scripts/networks.ts) and the
  app's local `ANVIL_DEV_KEY` (`packages/app/src/aztec/topup.ts`) both point at
  index **1**, which nothing else touches. Keep new local L1 write paths on
  that key.
- `npm run test:integration` goes through `scripts/run-integration.mjs`, which
  reruns only the test *files* that failed (each owns its own network, so a
  rerun is independent) up to `INTEGRATION_ATTEMPTS` (default 3) and prints a
  `::warning::` naming every retried file. That absorbs the local network's own
  races — time-warp `Invalid expiration timestamp`, pruned-checkpoint
  `Reference block … not found` — which we can't fix from this repo. It is not
  a place to park our own bugs: a file that fails every attempt still fails CI,
  and a file that keeps showing up in the warnings is a bug to chase.
- String encoding: 31-byte chunks, right-aligned per field
  (`packages/contracts/lib/encoding.ts`) — contract, tests, and app must agree.
- Claim types (single reference: `CLAIM_REGISTRY` in scripts/deploy.ts, also
  written into the app deployment JSON): 1 nationality, 2 age18 (both
  **zkPassport**-backed via `ZkPassportVerifier` — recursively verifies a
  zkPassport `outer_count_5` ZK-HONK proof; nationality discloses the country,
  age18 proves ≥18, both bind the Aztec account and use the passport's scoped
  nullifier as `unique_id`; registry roots anchored permissionlessly via
  `RegistryAnchor.sol` bound by admin `set_portal`. Built + `build:contracts` green
  (ZK proof = 458 fields / `PROOF_TYPE_HONK_ZK=6`); still needs a test fixture + the
  deploy/UI wiring — see docs/zkpassport-integration.md "Build status"), 3 Google org,
  4 Microsoft org (both reveal the employer *domain*), 7 ETH balance (**floored at 1
  whole ETH** — a ~0-balance address is trivially created, so a sub-1-ETH badge is no
  sybil signal; type 6 ETH-**address** was removed for the same reason: trivially
  minted, highest disclosure, zero sybil value), 8 ENS name, 13 ERC-20
  balance, 14 ERC-721 holder (both one balanceOf storage proof in
  EthStateVerifier), 19 Aztec token-sale participant (same EthStateVerifier
  storage-proof but the contract+slot are PINNED as immutable ctor args to the
  sale AuctionHook's `totalPurchased` mapping — Sepolia hook `0x00909344…` slot
  3 / mainnet hook `0x2DD6e0…` slot 2; proves `> 0`, binary badge), 15/16/18
  GitHub SSH key (one "github.com/<user>" badge over
  three self-sovereign SSHSIG verifiers: 15 = ecdsa-sha2-nistp256, 16 =
  ssh-ed25519, 18 = ssh-rsa 3072-bit — separate contracts because ACIR compiles
  all `if` branches; the app routes by the pasted key type), 17 supporter (a
  **pseudoclaim** — not verifier-backed; `topup`
  accumulates total FJ contributed into the badge). Types 5/9–12 (Apple/GitLab/
  Discord/Twitch/LinkedIn "account" claims on the `account_jwt` circuit) were
  **removed**: they revealed no attribute, only weak sybil resistance. Every
  claim's disclosure is tabulated in PROGRESS.md ("what each claim reveals").
- A claim worth adding must reveal a *fact* about the person (an attribute or
  provable holding), not merely "has an account somewhere" — the latter is only
  weak sybil resistance and was cut. New verifiers without a bb circuit: a claim
  provable from a plain signature/MPT proof is a **self-sovereign** contract
  verifier (EthStateVerifier/SshVerifier): the private `verify` fn
  inlines the crypto (secp256k1/secp256r1 + keccak/sha256, `std::` natively) and
  the proof material rides a capsule — no bb circuit, no browser proving. P-256
  sigs must be low-s normalized (see `scripts/ssh_proof.ts`). A fact provable
  from an on-chain action needs no verifier at all — it's a **pseudoclaim** the
  contract mints directly (e.g. `topup` → the supporter badge).
