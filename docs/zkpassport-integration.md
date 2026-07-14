# ZKPassport → Voice verifiers: integration design

Investigation date: 2026-07-11, SDK `@zkpassport/sdk@0.15.7`, circuits release
`0.19.0`, bb `4.2.0-aztecnr-rc.2`.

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
   `nullifier_type == 0` (non-salted; mock types 2/3 behind a dev flag).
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
