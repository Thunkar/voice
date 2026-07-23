# ZKPassport → Voice verifiers: integration design

> **2026-07-22 — UNBLOCKED and built.** The bb-major gap below is gone:
> `@zkpassport/sdk@0.16.1` pins `@aztec/bb.js@5.0.0`, and `zkpassport/circuits`
> `main` is tagged **`bb-v5.0.0`** + **`noir-v1.0.0-beta.22`** — our exact stack
> (aztec `5.0.1`). And the "no headless test proof" blocker is gone too: the
> circuits repo ships a full mock-passport toolkit. The verifier is built; see
> **"Build status (2026-07-22)"** at the bottom for what's done, what's
> environment-gated, and the exact steps to finish.

Investigation date: 2026-07-11, SDK `@zkpassport/sdk@0.15.7`, circuits release
`0.19.0`, bb `4.2.0-aztecnr-rc.2`.

## vk hosting — the SDK's `getHostedPackagedCircuitByVkeyHash` is dead (2026-07-23)

Symptom: on-device proving succeeds, then the app crashes with
`SyntaxError: Unexpected token '<'`. Root cause is **not** a wrong circuit — it's
a deprecated CDN inside `@zkpassport/utils`:

- The phone proves `outer_count_5` and stamps `outer.vkeyHash =
  0x1198dfe…de2c24`. That is correct and consistent everywhere: it equals what
  the **on-chain** RootRegistry manifest advertises (verify:
  `node scripts/zkpassport_proof.ts 11155111 <sepolia-rpc>`), what the phone
  proves against, and Voice's pinned `circuit_vk_hash`.
- `@zkpassport/utils`' `getHostedPackagedCircuitByVkeyHash` fetches
  `https://circuits.zkpassport.id/hashes/<hash>.json.gz` → **404** (HTML body,
  which the util then `JSON.parse`s → the `SyntaxError`). The `/artifacts/…` and
  `/versions/…` mirrors 404 too. The SDK's own `POST /public/proofs` 403 is
  unrelated and swallowed.
- The **working** host is `circuits2.zkpassport.id/<net>/by-hash/<0xhash>.json`
  (note the `2`, keep the `0x`; open CORS, so browser-fetchable). That's what
  `@zkpassport/registry`'s `RegistryClient.getPackagedCircuit(name, manifest)`
  uses — it returns the full packaged circuit incl. the vkey.
- Only the recursive `mode: "compressed"` flow hits this: Aztec verifies the
  outer proof in-circuit, so it needs the full 115-field vk. `compressed-evm`
  never fetches it (`getSolidityVerifierParameters`; the vk is baked into the
  Solidity verifier) — which is why the zkPassport team couldn't reproduce it.

**Fix (app-side only, no SDK fork): fetch the vk from the live host.**
`packages/app/src/aztec/zkpassport_claim.ts` → `fetchOuterVk(vkeyHash)` GETs
`circuits2.zkpassport.id/<net>/by-hash/<0xhash>.json` and `ultraVkToFields`s the
result; `scripts/zkpassport_fixture.ts` does the same (unblocking fixture
capture). No vk is committed. Collapse back to the one-line
`getHostedPackagedCircuitByVkeyHash` once `@zkpassport/utils` targets circuits2.

Current pin: `outer_count_5@0.20.0`, `0x1198dfe…de2c24`.

## ⚠ Correction (same day): bb version gap — no public v5 branch

The first draft claimed zkpassport's bb "== our stack". **Wrong**: verified
against npm gitHeads, `@aztec/bb.js@4.2.0-aztecnr-rc.2` is aztec-packages
commit `a4701a61` (2026-03-26, tag `v4.2.0-nightly.20260327` — the "aztecnr
rc.2" of the *4.2* line), **not an ancestor of `v5.0.0-rc.2`** (4269 commits
apart). Proof/vk wire formats change across bb majors, so today's production
zkpassport proofs **cannot** be verified by `verify_proof_with_type` under
our v5.0.0-rc.2 stack.

**Is there a v5 branch? No, not publicly** (checked 2026-07-11):
- `zkpassport/circuits` main pins bb.js `4.2.0-aztecnr-rc.2`; no v5/bb5-named
  branches; `md/aztec-generate-fixtures` is an old line (pkg 0.11.1).
- SDK latest (0.15.7) pins the same bb; registry releases (0.19.0 current)
  are built at that bb.
- aztec-packages vendors `zkpassport/circuits` as a submodule
  (`l1-contracts/lib/circuits` @ `5a1e852`, Nov 2025) to build the **L1
  Solidity verifier + fixtures** with zkpassport's own bb pin — it is not a
  bb5 port.

**Paths forward:**
1. **Ask the (in-house) team for a bb5-aligned circuits release** — outer
   circuits rebuilt with the aztec v5 bb, published to the registry. This is
   the real ask; everything below survives unchanged once it exists (only
   PROOF_SIZE/type-constant/vk-hash values move).
2. Interim fallback if ever needed: verify on L1 via their deployed Solidity
   verifier and bridge an attestation through the portal — works today,
   clunky, loses the in-contract elegance.

Everything below (flow, artifact formats, nullifier semantics, verifier
design) was verified against 0.19.0 and remains the design — **gated on a
bb5 circuits release**.

## Original verdict (format-level feasibility — still true, version-gated)

**In-Noir UltraHonk recursion over ZKPassport proofs works** (at matched bb). The
"compressed" (non-EVM) outer proof is ZK UltraHonk with the **poseidon2
transcript** — the recursion-friendly flavor — with a **115-field vk** (same
as ours) and **508-field proof** (`PROOF_TYPE_HONK_ZK = 7`; our org verifier
uses the no-zk 410/`PROOF_TYPE_HONK` shape, so the only structural difference
is the proof length + type constant). ZKPassport's own outer circuit calls
`std::verify_proof_with_type(..., PROOF_TYPE_HONK_ZK)` internally, their FAQ
explicitly blesses third-party Noir recursion, and the reference Noir code is
literally vendored in aztec-packages
(`l1-contracts/lib/circuits/src/noir/bin/main/outer/count_5/src/main.nr`).
Nobody has done it on Aztec L2 yet (the protocol's zkpassport use is L1-only,
for the validator faucet) — Voice would be first.

## The artifacts

- SDK flow: `zk.request({ scope, mode: "compressed", ... }).gte("age", 18)` /
  `.in("nationality", [...])` → QR → phone proves → `onResult` returns
  `ProofResult { proof (hex: publicInputs‖proof fields), vkeyHash, name:
  "outer_count_N", version, committedInputs }`.
- The **vk** comes from their circuit registry
  (`RegistryClient.getPackagedCircuit`) — published per version, poseidon2
  vk-hash committed on Ethereum. For `outer_count_5@0.19.0`:
  `vkey_hash 0x031ff248…52fe`, 4.13M gates, 10 real public inputs.
- Public input layout: `[cert_registry_root, circuit_registry_root,
  current_date, service_scope, service_subscope, ...param_commitments,
  nullifier_type, scoped_nullifier, oprf_pk_hash]`.
- **`scoped_nullifier` = H(passport_nullifier, sha256(domain), sha256(scope))**
  — deterministic per (passport, app, scope), unlinkable across apps. This is
  our per-human `unique_id`, exactly as PLAN.md hoped.
- Param commitments are recomputable in-circuit with poseidon2:
  age ≥ 18 ⇒ `poseidon2([1, 2, 18, 0])`; nationality-in ⇒
  `poseidon2([4, 200, ...alpha3 packed sums])`.

## The verifier contract (age/country twins of org_verifier)

Same pluggable interface, proof via user-scoped capsule
(`vk(115) ‖ proof(508) ‖ public_inputs(≤13) ‖ commitment preimages`):

1. `vk_hash = poseidon2(vk)`; assert ∈ admin-registered outer-circuit vk hashes.
2. Assert `public_inputs[0..1]` == pinned certificate/circuit registry roots
   (admin-updatable storage mirroring the Ethereum registry).
3. Assert scope binding: `public_inputs[3] == sha256("voice domain")[0..31]`,
   `[4] == sha256(claim scope)[0..31]` — precomputed constants.
4. Freshness: bound `current_date` against the anchor-block timestamp;
   `nullifier_type == accepted_nullifier_type` (a ctor arg: 0 non-salted for prod,
   2 non-salted-mock for a ZKR sandbox/dev deploy, 1/3 for a future vOPRF switch).
5. Recompute the param commitment for `claim_value` (min age / country list)
   and assert it appears in the commitments slice.
6. `std::verify_proof_with_type(vk, proof, public_inputs, vk_hash, 7)`.
7. Return `[claim_type, claim_value, scoped_nullifier]`.

Sizing: ~636-field capsule + ≤202 preimage fields; recursion cost comparable
to the org verifier (ZK variant marginally heavier). Dev loop: `devMode: true`
+ ZKPassport app mock passports + sepolia registry roots.

## Questions for the (in-house) ZKPassport team

1. Confirm the phone/cloud prover emits `outer_count_N` with `-t
   noir-recursive` (poseidon2 ZK) for `mode: "compressed"` — inferred from
   the SDK's verify defaults, worth a yes.
2. Proof-type constant drift: HONK_ZK was 6/proof 500 on circuits main,
   7/508 at 0.19.0 — what's the bb upgrade cadence vs aztec releases?
3. Would they publish/attest registry roots on Aztec post-acquisition?
   (Otherwise Voice's admin mirrors them.) Related: the
   `md/aztec-generate-fixtures` circuits branch suggests an official Aztec
   path is brewing — timeline for a packaged Noir lib?
4. Which `outer_count_N` a given query emits (sanctions/facematch add
   subproofs) — determines how many vk hashes to pin.
5. Salted (vOPRF) nullifiers are asserted-off in the outer circuit today —
   roadmap, if government-grade unlinkability is wanted later.

## Why we didn't build it tonight

Everything except the last mile is derisked (we already run HONK recursion
in production shape). The blocker for an end-to-end test is proof
*generation*: valid outer proofs need the ZKPassport mobile app (real or
mock passports) — there's no headless test-fixture path today (that's what
the fixtures branch seems to be about). Building the verifier contract
without a proof to feed it would be untestable code. Next concrete step:
get one `mode: "compressed"` ProofResult JSON (dev-mode, mock passport, from
the app) — with that fixture in hand, the verifier + tests are a one-day job
on the org_verifier template.

---

## Build status (2026-07-22) — permissionless registry anchoring

Design decisions (with grego): wire **both** claims; **country discloses the
nationality** (📍 names the country; `claim_value` = packed alpha-3); **bind the
Aztec account** into the proof; and anchor registry roots *permissionlessly*
from Ethereum (the `RegistryAnchor` pattern, twin of `VoiceAnchor`), not
admin-attested.

> **Productionization update:** the verifier was reverted to the simpler
> **`set_portal` mode** — identical to EthStateVerifier/VoiceAnchor. `RegistryAnchor`
> bakes the L2 recipient at construction (like `VoiceAnchor`), and the verifier
> binds it once via an admin init-once `set_portal` (the one deploy-circularity
> accommodation). The earlier call-param/immutable-ctor "zero admin" design was
> dropped as more complex than it was worth. Root anchoring stays permissionless
> **and is now Voice-incentivized** via `reward_registry_anchor` (bounty-paid
> relay, twin of `reward_anchor`). References below to a call-param recipient or
> an `l1_registry_anchor` ctor arg are superseded by this.

### Verified facts (bb 5.0.0 / aztec 5.0.1)

- Verify with `std::verify_proof_with_type(vk, proof, public_inputs, vk_hash,
  PROOF_TYPE_HONK_ZK)`, **`PROOF_TYPE_HONK_ZK = 6`** (was 7 at bb4). vk = **115**
  fields, ZK proof = **458** (bb's `create_honk_recursion_constraints` enforces
  this at VK-gen; the old 508 was the bb-4.2 figure), public inputs = **10** (query resolves to
  `outer_count_5`: 3 base + 2 disclosure subproofs).
- Outer public-input layout (from `outer/count_5/src/main.nr` + SDK
  `recursion.js`): `[0] certificate_registry_root · [1] circuit_registry_root ·
  [2] current_date(unix s) · [3] service_scope · [4] service_subscope ·
  [5],[6] param_commitments · [7] nullifier_type · [8] scoped_nullifier ·
  [9] oprf_pk_hash`. `scoped_nullifier` = the per-passport `unique_id`.
- Param commitments recomputed in-contract, **byte-exactly** mirroring
  zkpassport's Noir libs (same `poseidon` crate — noir-lang/poseidon v0.3.0, the
  one Voice already proved == `@aztec/foundation` poseidon2):
  - age≥18: `Poseidon2([1, 2, 18, 0], 4)`
  - bind(user): `Poseidon2([8, 17, ...pack31(data509)], 19)`, where
    `data509 = [1, 0, 32, ...account_be32, 0×474]` (BoundData for a user_address).
  - disclose(nat): `Poseidon2([0, 4, pack_bits(mask90), ...pack31(bytes90)], 6)`;
    nationality = disclosed bytes `[54..57]` (TD3), packed big-endian = `claim_value`.
- Registry roots: zkPassport's Ethereum **RootRegistry** getter is
  `latestRoot(bytes32 registryId)` (selector `0xc3bc16e8`), IDs **1 = certificate,
  2 = circuit**; `latestRoot(1)`/`latestRoot(2)` are exactly the proof's
  `publicInputs[0]`/`[1]` (schema-v1 composed roots). Mainnet RootRegistry
  `0x1D0000020038d6E40E1d98e09fA1bb3A7DAA8B70`.
- Registry-anchor message selector `keccak256("anchor_registry_root(bytes32,bytes32)")[0..4]`
  = **`0x4970c941`** (mirrored in `RegistryAnchor.sol` and the L2 verifier).
- Pinned `circuit_vk_hash` = poseidon2 of the 115 outer vk fields (== bb's
  `vk_hash` file == registry `vkey_hash`). For `outer_count_5` compiled at our
  toolchain this was `0x1198dfebe80606e31ccabb351a7f27a9dfc1160e36614523a19a0c3648de2c24`
  (re-derive per circuits version with `getZkPassportVkHash`).

### Done + verified this session

- **`packages/l1/src/RegistryAnchor.sol`** + **`MockRootRegistry`** (in
  `MockAssets.sol`): permissionless L1→L2 anchor reading `latestRoot(1/2)` and
  posting `sha256(selector‖certRoot‖circuitRoot)>>8` via the Inbox. The L2
  recipient is a *call param* so there's no deploy-order circularity → no admin
  `set_portal`. **`forge build` green; artifacts committed** (`build:l1` now
  extracts all three via `extract-artifacts.mjs`).
- **`packages/contracts/verifiers/zkpassport_verifier/`** (`src/main.nr` +
  `src/commitments.nr`): ctor `(circuit_vk_hash, service_scope, service_subscope,
  accepted_nullifier_type, admin)` with the L1 `RegistryAnchor` bound once via admin `set_portal`
  (see the productionization note above),
  permissionless `anchor_registry_root` (init-once `valid_cert_roots` /
  `valid_circuit_roots` maps), and `verify()` doing root-membership + scope pin +
  non-salted-nullifier + bind-commitment + per-claim constraint commitment +
  `verify_proof_with_type(.., 6)`. **`nargo compile` green** (added to the
  workspace + `poseidon` v0.3.0 dep).
- **`scripts/zkpassport_proof.ts`**: `getZkPassportVkHash(chainId, rpcUrl)` (deploy pin, from the registry manifest),
  the fixture type + loader, and `buildZkPassportBlob` (capsule slot-1 layout
  `vk(115)‖proof(458)‖public_inputs(10)` = 583 fields; country adds the disclose
  preimage at slot 2). `@zkpassport/sdk` + `@zkpassport/utils` added as deps.
- **The committed TS artifact `ZkPassportVerifier.ts` is built** (`npm run
  build:contracts` green). The earlier "OOM" was a misread: `bb` exits with
  "code null" on the recursion-constraint assertion too, and the real cause was
  the wrong proof size (508 → 458). VK-gen peaks well under 500 MiB.

### Still needed: a test fixture

`test/integration/fixtures/zkpassport-{age,nationality}.json` — a real
`outer_count_5` proof. Two ways:

- **From the ZKPassport app in dev mode (easiest):** `node
  scripts/zkpassport_fixture.ts age` (then `… nationality`) drives the SDK with
  `mode:"compressed", devMode:true`, prints a link to open in the app (mock ZKR
  passport), and writes the fixture JSON on result. See "Generating a fixture"
  below.
- **Fully headless (CI):** in a clone of `zkpassport/circuits` (tag `bb-v5.0.0`),
  `npm ci` + `npm run compile`, then adapt `src/ts/tests/outer.test.ts` — mock
  "JOHNNY SILVERHAND" AUS passport → `compare_age`/`disclose_bytes` + `bind`
  subproofs → `getOuterCircuitInputs` → `Circuit.from("outer_count_5").prove(..)`.

### App side — DONE (typechecks clean against the built artifact + SDK)

- **`packages/app/src/aztec/zkpassport_claim.ts`** — `proveZkPassport(deployment,
  account, query, {onUrl, onPhase})`: real `@zkpassport/sdk`
  `request({scope, mode:"compressed", devMode, projectID, uniqueIdentifierType:
  NON_SALTED})`, `.gte("age",18)` / `.disclose("nationality")`,
  `.bind("user_address", account)`, `.done()`; surfaces the link via `onUrl`; on
  `onResult` builds `{blob(583), discloseTail?, claimValue, label}` (vk via
  `getHostedPackagedCircuitByVkeyHash`, `getProofData` for proof+publicInputs,
  disclose tail from `committedInputs.disclose_bytes`).
- **`voice_client.ts`** — `verifyZkPassport` / `registerWithZkPassport` + the
  slot-1 (+ slot-2 disclose) capsule builder; `ZkPassportVerifier` registered in
  `verifierArtifacts` (guarded on `verifiers.zkpassport` being present).
- **`deployment.ts`** — `ClaimKind += "zkpassport"`, `ClaimInfo.query`,
  `verifiers.zkpassport?` (optional), and a `zkPassport?: {domain, projectID?,
  scope, devMode}` config block.
- **`Claims.tsx`** — the `zkpassport` row renders a "Prove with passport" button
  (📍 / 🔞 icons kept); `PHASE_LABEL` gained `request`/`scan`. **`App.tsx`** —
  `onZkPassport(query)` wired in both the verify panel and `registerActions`
  (opens the SDK link; `claimTypeOf` gained a `query` filter).
- **`.env.example` + `scripts/env.ts`** — every deploy var documented + a no-dep
  loader (Node 24 `parseEnv`) hooked into deploy/fixture/provision; explicit env
  wins over `.env`. Includes the `ZKP_*` vars.
- **`scripts/anchor.ts`** — `deployRegistryAnchor`, `deployMockRootRegistry`
  (seeds cert/circuit roots), `anchorRoots` (reads L1 roots → L1→L2 message).

### Deploy — DONE (scripts typecheck clean; run on a live network to exercise)

`scripts/deploy.ts` wires the zkPassport verifier fully automatically — **no proof
and no version to pin**. Everything is derived from zkPassport's Ethereum
RootRegistry + the domain (helpers in `scripts/zkpassport_proof.ts`); if the
registry is unreachable the block is skipped with a warning so an offline local
loop still deploys:
- `circuit_vk_hash` = `getZkPassportVkHash(chainId, rpcUrl)` — reads the current
  circuit manifest (`RegistryClient.getCircuitManifest()`) and returns
  `circuits.outer_count_5.hash`, so it always matches whatever the app proves
  against (verified: manifest v0.20.0 → `0x1198df…`).
- `service_scope` / `service_subscope` = `getZkPassportScopes(domain, scope)`
  (`sha256(domain|scope)[0..31]` — the exact values every proof carries at
  `public_inputs[3]`/`[4]`).
- cert/circuit roots — `RegistryAnchor` reads them live from zkPassport's Ethereum
  `RootRegistry` (`ZKPASSPORT_ROOT_REGISTRY` = `0x1D0000020038d6E40E1d98e09fA1bb3A7DAA8B70`,
  same on mainnet + Sepolia). Local seeds a `MockRootRegistry` from
  `getZkPassportRoots(chainId, rpcUrl)` so it mirrors real state.

**`scripts/deploy.ts`** (only intricate part is an ordering wrinkle: the verifier
takes the anchor as an *immutable ctor arg* — no admin `set_portal` — so
`RegistryAnchor` must be deployed *before* the verifier step, unlike
`EthStateVerifier`'s after-the-fact `anchorPortal`):
  1. Pre-step (before/at `runDeployment`, with a node for `getNodeInfo`): pick the
     RootRegistry — real `ZKPASSPORT_ROOT_REGISTRY` on testnet, or
     `deployMockRootRegistry(getZkPassportRoots(...))` on local — then
     `deployRegistryAnchor({rootRegistry})` → `registryAnchorAddr`.
  2. Flip the two `CLAIM_REGISTRY` rows to `kind:"zkpassport"` (type 1 →
     `query:"nationality"` reward 75, type 2 → `query:"age"` reward 50; drop
     `localOnly`). Add `query` to the JSON claim mapping + a `zkpassport` verifier
     address + a `zkPassport` config block (domain/projectID from env, scope,
     devMode = network!=="mainnet").
  3. `zkPassportVerifier` contract step: `initializerArgs = [vkHash, serviceScope,
     serviceSubscope, EthAddress(registryAnchorAddr)]` (all resolved above).
  4. `set_verifier(1, …, 75)` / `set_verifier(2, …, 50)` actions (mirror `setVerifier_org`).
  5. `anchorRegistryRoots` action (mirror `anchorGenesis`): `anchorRoots({
     anchorAddress, l2Recipient: ctx.contract("zkPassportVerifier") })` →
     `waitForL1ToL2Message` → `.anchor_registry_root(certRoot, circuitRoot, messageIndex)`.

**The fixture is only for the integration TESTS** (to run a real proof through
`verify()`), not the deploy: mirror `org_claim*.test.ts`, exercise the anchor
round-trip like `eth_balance_claim.test.ts` (deploy `MockRootRegistry` +
`RegistryAnchor` on the in-process anvil via the `anchor.ts` helpers), and cover
happy age/nationality, cross-account nullifier dedup, wrong-`claim_value`,
proof-bound-to-another-address, and un-anchored-root rejections; `_proven` variant
adds real ClientIVC + a tamper-rejection. Consume the committed fixture via
`loadZkPassportFixture`.

**Tests** `test/integration/zkpassport_claim{,_proven}.test.ts`: mirror
`org_claim*.test.ts`, exercise the real anchor path like
`eth_balance_claim.test.ts` (deploy `MockRootRegistry` + `RegistryAnchor` on the
in-process anvil via the new `anchor.ts` helpers, `anchorRoots` → relay), and
cover happy age/nationality, cross-account nullifier dedup, wrong-`claim_value`,
proof-bound-to-another-address, and un-anchored-root rejections; the `_proven`
variant runs real ClientIVC + a tamper-rejection. Consume the committed fixture
via `loadZkPassportFixture`.

### Open items to confirm against the first generated fixture

- The exact `service_scope` / `service_subscope` the SDK derives for Voice's
  domain (pin those TS-side at deploy and assert `publicInputs[3..4]` match).
- `param_commitments` ordering is query-dependent → the verifier uses
  *membership* (both present), not position — confirm the fixture has {constraint,
  bind} in either order.
- That the disclose `mask`/`disclosed_bytes` the SDK exposes in `committedInputs`
  reproduce the disclose commitment via `commitments::disclose_commitment` (the
  MAX_MRZ_LENGTH=90 layout + nationality@54).

### Generating a fixture (ZKPassport app, dev mode)

`scripts/zkpassport_fixture.ts` captures a real proof from the dev-mode app:

1. Pick the **bound address** — the Aztec account the integration test will claim
   as. Use a fixed dev address and pass it as arg 3 (default is a placeholder).
2. `node scripts/zkpassport_fixture.ts age <boundAddress>` — it prints a link.
   Open it on the phone running **ZKPassport in dev mode** (it uses the mock
   "ZKR" sandbox passports), approve, and the script writes
   `test/integration/fixtures/zkpassport-age.json`.
3. Repeat: `node scripts/zkpassport_fixture.ts nationality <boundAddress>`.
4. Note the printed `certRoot` / `circuitRoot` / `serviceScope` / `serviceSubscope`
   — the deploy seeds `MockRootRegistry` with the roots and pins the scope from
   these (they're the ZKR sandbox values; identical across dev-mode proofs).
5. The two JSONs are what `loadZkPassportFixture()` and the integration tests read.

`scope` (arg 4, default `"voice"`) and `domain` (arg 5) must match what the app
and deploy pin; keep them identical between the age and nationality captures.

**Registered-project flow (real passports).** The app only submits a result to a
domain verified for a project on https://dashboard.zkpassport.id. Register a
project, add your domain to its allowed origins, grab the project id, then:

```
ZKP_DEV_MODE=0 ZKP_DOMAIN=<your-domain> ZKP_PROJECT_ID=<proj_id> \
  node scripts/zkpassport_fixture.ts nationality <boundAddress>
```

(`ZKP_SCOPE` overrides the scope; keep it identical across captures.) Dev mode
(`ZKP_DEV_MODE=1`, the default) uses ZKR mock passports but its result
submission was observed broken 2026-07-22 — real mode + a registered domain is
the reliable path.
