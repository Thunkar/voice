/**
 * zkPassport claim pipeline — the reference for Voice's country (claim type 1)
 * and age-18 (type 2) claims, verified in-contract by `ZkPassportVerifier`.
 *
 * A zkPassport "compressed" proof is a ZK UltraHonk `outer_count_5` proof that
 * recursively wraps 3 base subproofs + 2 disclosure subproofs. In production the
 * proof comes from the ZKPassport mobile app via `@zkpassport/sdk` (see the
 * browser twin `packages/app/src/aztec/zkpassport_claim.ts`); the verifier only
 * ever sees the outer proof + its vk + public inputs (all private capsule inputs).
 *
 * This module provides:
 *   - `getZkPassportVkHash()` — the value to pin as the verifier's
 *     `circuit_vk_hash` at deploy (poseidon2 of the outer circuit's vk fields,
 *     == the `vkey_hash` the registry publishes and the prover uses).
 *   - the fixture type + loader the integration tests consume.
 *   - `buildZkPassportBlob()` — assemble the capsule blob from a proof result,
 *     shared by tests and the browser client.
 *
 * Generating a *test* proof headlessly (no phone) is done with zkPassport's own
 * mock-passport toolkit — see `docs/zkpassport-integration.md` ("Generating a
 * test fixture"); the result is committed as `test/integration/fixtures/*.json`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

import { Fr } from "@aztec/foundation/curves/bn254";

// @zkpassport/utils' ESM build pulls i18n-iso-countries, which imports JSON
// without an import attribute — Node 24's strict ESM loader rejects that. Its
// CJS build requires JSON the classic way, so load it through createRequire
// (same trick org_proof.ts uses for noir-jwt).
const require = createRequire(import.meta.url);
const { getServiceScopeHash, getServiceSubscopeHash } = require("@zkpassport/utils") as {
  getServiceScopeHash: (domain: string) => bigint;
  getServiceSubscopeHash: (scope: string) => bigint;
};

type RegistryClientCtor = new (o: { chainId: number; rpcUrl: string }) => {
  getCircuitManifest(): Promise<{ version?: string; circuits: Record<string, { hash: string }> }>;
  getLatestCertificateRoot(): Promise<string>;
  getLatestCircuitRoot(): Promise<string>;
};
const registryClient = (chainId: number, rpcUrl: string) => {
  const { RegistryClient } = require("@zkpassport/registry") as { RegistryClient: RegistryClientCtor };
  return new RegistryClient({ chainId, rpcUrl });
};

/**
 * zkPassport's Ethereum RootRegistry — same deterministic CREATE2 address on
 * mainnet and Sepolia. `RegistryAnchor` reads `latestRoot(1/2)` from it; local
 * networks deploy a `MockRootRegistry` seeded from `getZkPassportRoots` instead.
 */
export const ZKPASSPORT_ROOT_REGISTRY = "0x1D0000020038d6E40E1d98e09fA1bb3A7DAA8B70";

/**
 * The verifier's pinned `service_scope` / `service_subscope`, computed from the
 * app's domain + scope exactly as the SDK does (`sha256(x)[0..31]`). These equal
 * `public_inputs[3]`/`[4]` in every proof, so they're derivable with no proof.
 */
export function getZkPassportScopes(
  domain: string,
  scope: string,
): { serviceScope: string; serviceSubscope: string } {
  return {
    serviceScope: new Fr(getServiceScopeHash(domain)).toString(),
    serviceSubscope: new Fr(getServiceSubscopeHash(scope)).toString(),
  };
}

/**
 * Current certificate + circuit registry roots from zkPassport's Ethereum
 * RootRegistry. Testnet/mainnet read them live via `RegistryAnchor`; this is for
 * seeding the local `MockRootRegistry` so local mirrors real state (and a real
 * proof captured against these roots verifies locally). `rpcUrl` must reach the
 * chain the RootRegistry is on (mainnet or Sepolia).
 */
export async function getZkPassportRoots(
  chainId: number,
  rpcUrl: string,
): Promise<{ certRoot: string; circuitRoot: string }> {
  const client = registryClient(chainId, rpcUrl);
  const [certRoot, circuitRoot] = await Promise.all([
    client.getLatestCertificateRoot(),
    client.getLatestCircuitRoot(),
  ]);
  return { certRoot, circuitRoot };
}

/** The outer circuit our two queries (constraint + bind) resolve to: 3 base + 2
 *  disclosure subproofs. Both age>=18 and disclose-nationality use it. */
export const OUTER_CIRCUIT_NAME = "outer_count_5";

/** vk = 115 fields, ZK proof = 458 fields, 10 public inputs (bb 5.0.0; bb's
 *  `create_honk_recursion_constraints` enforces 458 for the ZK-HONK shape).
 *  Mirror of the globals in `zkpassport_verifier/src/main.nr`. */
export const VK_FIELDS = 115;
export const PROOF_FIELDS = 458;
export const PUBLIC_INPUTS = 10;

/**
 * The circuit vk hash to pin as `ZkPassportVerifier`'s `circuit_vk_hash` — the
 * exact value `std::verify_proof_with_type` checks. Resolved automatically from
 * the current zkPassport circuit manifest (the RootRegistry's latest circuit
 * root drives it), so there's no version to guess — it always matches whatever
 * the app/phone proves against. `chainId`/`rpcUrl` must reach the chain the
 * RootRegistry lives on (mainnet or Sepolia).
 */
export async function getZkPassportVkHash(chainId: number, rpcUrl: string): Promise<string> {
  const manifest = await registryClient(chainId, rpcUrl).getCircuitManifest();
  const entry = manifest.circuits[OUTER_CIRCUIT_NAME];
  if (!entry?.hash) {
    throw new Error(
      `${OUTER_CIRCUIT_NAME} not in the zkPassport circuit manifest (v${manifest.version ?? "?"})`,
    );
  }
  return entry.hash; // == poseidon2(vk)
}

/**
 * A committed fixture: a real `outer_count_5` proof from a mock passport, bound
 * to `boundAddress`, plus everything the verifier + anchor need. Produced by the
 * generation procedure in docs/zkpassport-integration.md.
 */
export interface ZkPassportFixture {
  /** "age" (claim type 2) or "nationality" (claim type 1). */
  query: "age" | "nationality";
  /** The Aztec account the proof is bound to (`.bind("user_address", ...)`). */
  boundAddress: string;
  /** Outer proof: 508 fields. */
  proof: string[];
  /** Outer vk: 115 fields. */
  vk: string[];
  /** Outer public inputs: 10 fields (see the layout in the verifier). */
  publicInputs: string[];
  /** poseidon2(vk) — the pinned circuit_vk_hash. */
  vkHash: string;
  /** publicInputs[0] / [1] — the roots the mock RootRegistry must serve. */
  certRoot: string;
  circuitRoot: string;
  /** publicInputs[3] / [4] — the scope the verifier pins. */
  serviceScope: string;
  serviceSubscope: string;
  /** publicInputs[8] — the per-passport nullifier (unique_id). */
  scopedNullifier: string;
  /** The claim value Voice attaches: 1 for age (marker), packed alpha-3 for nationality. */
  claimValue: string;
  /** Country claims only: the disclose preimage for capsule slot 2. */
  discloseTail?: { mask: number[]; disclosedBytes: number[] };
}

export function loadZkPassportFixture(query: "age" | "nationality"): ZkPassportFixture {
  const path = join(import.meta.dirname, "..", "test", "integration", "fixtures", `zkpassport-${query}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as ZkPassportFixture;
}

/**
 * Assemble the capsule blob at slot 1: `vk(115) ‖ proof(508) ‖ public_inputs(10)`
 * = 633 fields. Country claims additionally ship the disclose preimage at slot 2.
 * Order + widths must match `CORE_BLOB_FIELDS` in the verifier.
 */
export function buildZkPassportBlob(f: {
  vk: string[];
  proof: string[];
  publicInputs: string[];
}): string[] {
  if (f.vk.length !== VK_FIELDS) throw new Error(`vk must be ${VK_FIELDS} fields, got ${f.vk.length}`);
  if (f.proof.length !== PROOF_FIELDS) throw new Error(`proof must be ${PROOF_FIELDS} fields`);
  if (f.publicInputs.length !== PUBLIC_INPUTS) throw new Error(`expected ${PUBLIC_INPUTS} public inputs`);
  return [...f.vk, ...f.proof, ...f.publicInputs];
}

// ── CLI: print the pinned vk hash resolved from the live registry ────────────
if (process.argv[1]?.endsWith("zkpassport_proof.ts")) {
  const chainId = Number(process.argv[2] ?? 11155111); // default: Sepolia
  const rpcUrl = process.argv[3] ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const hash = await getZkPassportVkHash(chainId, rpcUrl);
  console.log(`${OUTER_CIRCUIT_NAME} vk hash (chain ${chainId}):`, hash);
}
