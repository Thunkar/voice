/**
 * The one place that turns an RS256 modulus into the poseidon2 key commitment
 * `OrgVerifier.add_signing_key` stores. This MUST stay bit-identical to the
 * circuit's key hash (18 × 120-bit limbs, poseidon2) — so it lives once and is
 * shared by the deploy script (Node), the admin dashboard (browser), and any
 * test. Only the base64url→bigint decode differs by environment; that stays at
 * the call sites (Buffer vs atob).
 */
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";
import { Fr } from "@aztec/foundation/curves/bn254";

/** Split a bigint into `numChunks` little-endian limbs of `chunkBits` bits. */
export function splitBigIntToChunks(
  value: bigint,
  chunkBits: bigint,
  numChunks: number,
): bigint[] {
  const chunks: bigint[] = [];
  const mask = (1n << chunkBits) - 1n;
  for (let i = 0; i < numChunks; i++) {
    chunks.push((value >> (chunkBits * BigInt(i))) & mask);
  }
  return chunks;
}

/** poseidon2 over the 18 × 120-bit modulus limbs — the circuit's key hash. */
export function keyHashFromModulus(modulus: bigint): Promise<Fr> {
  return poseidon2Hash(splitBigIntToChunks(modulus, 120n, 18).map((l) => new Fr(l)));
}

/** base64url modulus (JWK `n`) → key hash. Uses atob (browser + Node 24). */
export function keyHashFromJwkModulus(n: string): Promise<Fr> {
  const bytes = Uint8Array.from(atob(n.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
  const modulus = BigInt("0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
  return keyHashFromModulus(modulus);
}
