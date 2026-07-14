# Voice

A fully decentralized, serverless social network on Aztec. You either pay with
currency or you pay with your data — Voice makes that trade explicit,
consensual, and zero-knowledge.

- Post and upvote under a **pseudonym**; the account↔pseudonym link exists only
  in a private note. Balances (**dB**, decibels) are private notes too.
- **Upvotes are anonymous** and optionally claim-attested: "someone from
  🏢 acme.com liked this" — proven against historical public state, the
  pseudonym never revealed. Authors collect upvote earnings into their
  private balance.
- Earn dB by **revealing claims about yourself** through pluggable ZK
  verifier contracts — workplace via Google/Microsoft JWT proofs, unique
  Apple account, Ethereum address ownership, ETH balance (Merkle-Patricia
  proofs against a **trustlessly anchored** L1 state root), ENS names — or by
  **topping up** with bridged Fee Juice.
- On real networks registration itself is claim-gated (`register_with_claim`):
  the claim reward is the signup grant. Local networks keep a dev faucet.
- The Voice contract is **its own FPC**: every user-facing function is a fee
  entrypoint that sponsors its own transaction — users never hold fee juice
  and never deploy an account.

See [PLAN.md](PLAN.md) for the architecture and [PROGRESS.md](PROGRESS.md) for
build status and decisions.

## Glossary

The same words appear in the contract, the tests, and the app — they mean
exactly this, everywhere:

- **dB (decibel)** — the app currency ("loudness budget"). Held as private
  **BalanceNote**s; nobody can read your balance. Minted by claims, top-ups
  and (on dev networks) the register grant; burned by posting and the
  non-author share of upvotes. There is deliberately **no transfer function**
  — upvoting is the only value-moving edge.
- **Pseudonym** — your public identity: a unique handle in the on-chain
  **directory**, keyed by `pseudonym_id = poseidon2(name)`. Everything public
  (posts, badges, upvote counts) hangs off the pseudonym.
- **Account** — the Aztec account behind the pseudonym (an initializerless
  Schnorr account living in the browser's localStorage; never deployed
  on-chain). The account↔pseudonym link exists **only** in a private
  **ProfileNote** — it never appears in public state.
- **Registration** — creating a pseudonym. On local networks the config's
  **register grant** mints free dB (dev faucet); on real networks the grant is
  0 and `register_with_claim` is the only door in: proving a claim *is* the
  signup, and its reward funds your first posts.
- **Claim** — a fact about yourself proven in zero knowledge ("works at
  acme.com", "holds ≥ 100 ETH"). Claiming mints the claim type's **reward**
  and publicly attaches the **claim value** (e.g. the packed domain) to your
  pseudonym as a **badge**.
- **Claim type** — a numbered entry in the claim registry (`CLAIM_REGISTRY`
  in scripts/deploy.ts): 1 country, 2 age18 (mock, local-only), 3 Google org,
  4 Microsoft org, 6 ETH address, 7 ETH balance, 8 ENS name, 13 ERC-20 balance,
  14 NFT holder, 15 GitHub SSH key, 17 supporter (top-up pseudoclaim). Every
  claim must reveal a *fact* about you; "you have an account on platform X"
  claims were dropped (see the disclosure table below).
- **Verifier** — a pluggable contract implementing the **IVerifier**
  interface: `verify(user, claim_type, claim_value, secret) -> [claim_type,
  claim_value, unique_id]`. Registered per claim type by the admin
  (init-once — a verifier can never be swapped under existing claims). A
  **self-sovereign** verifier (below) needs no new circuit; a fact provable
  from an on-chain action needs no verifier at all (a pseudoclaim).
- **OIDC claim / OrgVerifier** — the workplace claims (Google + Microsoft 365)
  share one verifier contract, `OrgVerifier`, deployed as one instance per
  provider (each pinned to a circuit vk-hash + its own attested JWKS). Google
  uses the domain-checking `org_jwt`, Microsoft the email_verified-less
  `org_jwt_ms`; both reveal the employer **domain** (the meaningful fact — the
  Google/Microsoft account is just the means). In the code the same concept
  wears a few hats: registry `kind: "oidc"`, crate `org_verifier`, the two
  circuits, and the UI label. They all mean *a workplace proven from a signed
  identity-provider token*.
- **Pseudoclaim** — a badge the contract mints from an on-chain action rather
  than a ZK proof. Currently just **supporter**: `topup` accumulates the total
  Fee Juice a pseudonym has contributed into a public badge. Trustless (minted
  from the actually-bridged amount), not verifier-backed, never shown in the
  "verify & earn" list.
- **Self-sovereign verifier** — a claim provable from a plain signature or a
  Merkle-Patricia proof, verified *directly* in the contract's private
  `verify` (no inner ZK circuit, no browser proving): `EthVerifier` (secp256k1
  address ownership), `EthStateVerifier` (secp256k1 + MPT for ETH balance, ENS,
  and **ERC-20 balance / ERC-721 holder** — the last two are one
  `balanceOf[signer]` storage proof, claim type only picks the badge), and
  `SshVerifier` (P-256 / `ecdsa-sha2-nistp256` — the user signs the account
  binding with a GitHub SSH key; the contract re-derives the `ssh-keygen -lf`
  fingerprint in-circuit, and `github.com/<user>.keys` makes the identity link
  publicly auditable, from which contributions are auditable too). Proof
  material rides a capsule; soundness is the in-circuit checks.
- **unique_id / claim nullifier** — the verifier's stable identifier for the
  real-world identity behind a proof (a JWT `sub` hash, an ETH address, an
  ENS namehash). Voice nullifies `poseidon2([claim_type, unique_id])`, so
  each real-world identity backs **one claim per type, ever**, across all
  accounts — that's the sybil resistance.
- **Capsule** — PXE-local storage that carries proof material (JWT proofs,
  Merkle-Patricia proofs, block headers) into a private call without making
  it part of the transaction. Scoped to the user; contents never leave the
  device.
- **Sponsored transaction** — a tx whose entrypoint is one of Voice's own
  functions (`from: NO_FROM`): the function bills dB, then claims
  fee-payership itself (`set_as_fee_payer + end_setup`). Users never hold Fee
  Juice. This is Voice acting as its own **FPC** (fee-paying contract).
- **Setup vs revertible phase** — the two halves of a sponsored tx. Before
  `end_setup()`: non-revertible; this is where dB is debited (a failed check
  here aborts proving — the tx never exists). After: revertible; effects here
  are squashed together if a public check fails (name taken, pot changed) —
  that's what makes registration/claims/sweeps atomic.
- **Upvote** — anonymous by default (a per-(message, account) nullifier stops
  doubles; nobody learns who). Routes `author_share_bps` of the price into
  the message's **earnings pot** and burns the rest.
- **Attribution** — optionally flashing a badge on an upvote ("someone from
  🏢 acme.com liked this"), proven against the upvoter's own claim in
  *historical public state* — a membership proof that never reveals which
  pseudonym's claim was read.
- **Sweep / collect** — the author draining a message's earnings pot into
  private BalanceNotes. The client passes the pot value it read; if an upvote
  raced in, the tx reverts and you retry with the fresh amount.
- **Job / action queue** — every write (register, post, upvote, collect) is a
  persisted **job**. Jobs run one at a time in the background, so the UI never
  blocks; they show per-phase progress (sync → simulate → prove → submit →
  mine) in a corner tray and **survive a reload or crash**, resuming
  automatically. A resumed job either polls its submitted tx to completion or
  re-runs from its intent — guarded by an on-chain idempotency check so it can
  never double-apply. Cancellable before submit, not after.
- **Top-up** — bridging **Fee Juice** (Aztec's fee asset) from L1 into
  Voice's public balance and minting dB at `wei_per_db`. Self-paying: the tx
  covers its own fee out of the claimed juice, so it works with 0 dB and an
  empty reserve. This is also how the **reserve** grows.
- **Reserve** — Voice's public Fee Juice balance, which pays for every
  sponsored tx. The operator dashboard shows it against the **implied
  liability** (circulating dB × wei_per_db).
- **Config** — the economics knobs (prices, author share, register grant,
  wei_per_db). A **DelayedPublicMutable**: the admin can schedule changes,
  but they take effect only after a 1-day on-chain delay — readable from
  private circuits, never changeable under anyone's feet.
- **Anchor (trustless)** — `VoiceAnchor.sol` on L1 reads `blockhash(n)`
  on-chain and messages it to L2; anyone relays it into the verifier
  (`anchor_root`). ETH balance/ENS proofs then open the block **header**
  against the anchored hash and use its stateRoot — no trusted party.
- **Attested root** — the admin-vouched alternative for chains the rollup
  does *not* settle on (e.g. Sepolia roots on a local network). Fully
  trusted; used only where the trustless anchor can't reach.
- **JWKS attestation** — the admin committing poseidon hashes of an identity
  provider's RS256 signing keys on-chain; JWT proofs must verify against an
  attested key. Init-once per key (rotation adds keys; old ones stay valid).
- **Supply counters** — `total_minted` / `total_burned`, the public audit
  trail of every dB created and destroyed.

## Prerequisites

- Node 24 (`nvm use`)
- Aztec toolchain `5.0.0-rc.2` (`aztec-up use 5.0.0-rc.2`)

## Develop

```bash
npm install
npm run build:contracts        # aztec compile + codegen
aztec start --local-network    # terminal 1: anvil + node
npm run deploy                 # terminal 2: publish Voice + verifier, fund reserve
npm run dev                    # terminal 3: app at http://localhost:5173
```

## Test

```bash
npm run test:contracts         # TXE unit tests (aztec test)
npm run test:integration       # vitest against an in-process network
npm run test:e2e               # Playwright (needs local network + deploy)
```

## Layout

- `packages/contracts` — Nargo workspace: `voice` (app + FPC + ledger), the
  verifier contracts (`mock_verifier`, `org_verifier`, `eth_verifier`,
  `eth_state_verifier` + vendored MPT module, `ssh_verifier`), TXE `test`
  crate; committed TS artifacts.
- `packages/circuits` — off-protocol Noir circuits proven in-browser and
  verified in-contract (`org_jwt`, `org_jwt_ms`, `account_jwt`, vendored
  `noir_jwt`).
- `packages/l1` — `VoiceAnchor.sol`, the permissionless L1 blockhash anchor
  (forge; extracted artifact committed — `npm run build:l1`).
- `packages/app` — Vite + React + vanilla-extract frontend; no server, the
  feed is the contract's public event log. Writes go through a **persistent
  action queue** (`src/aztec/job_queue.ts` + `embedded_wallet.ts` phase
  reporting): actions are enqueued, run in the background, show per-phase
  progress in a job tray, and survive a reload/crash — resuming automatically
  and landing exactly once.
- `lib/aztec-kit` — vendored deploy/testing/bridging framework (verbatim from
  aztec-kit via aztec-private-voting; delete when upstreamed).
- `scripts/deploy.ts` — declarative, idempotent deployment spec (also the
  claim-type registry the app is driven by).
- `test/integration`, `e2e` — the other two test tiers.
