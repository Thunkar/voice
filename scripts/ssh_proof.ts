/**
 * SSH-key ownership proof material for the SshVerifier contract. Everything
 * here is standard crypto — no ZK circuit, no proving. The verifier contract
 * re-derives all of it in-circuit; these helpers just produce the capsule blob
 * and the expected fingerprint so the app/test can call `claim`.
 *
 * Key type is `ecdsa-sha2-nistp256` (NIST P-256) — a GitHub-supported SSH key
 * type that Noir's std `ecdsa_secp256r1` verifies natively. Generate one with
 *   ssh-keygen -t ecdsa -b 256 -f voice_key
 * and its `ssh-keygen -lf voice_key.pub` fingerprint equals `sshFingerprint`.
 */
import { generateKeyPairSync, sign, createHash, type KeyObject } from "node:crypto";
import { Fr } from "@aztec/foundation/curves/bn254";

export interface SshKey {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

/** A fresh P-256 SSH keypair (test helper). */
export function makeSshKey(): SshKey {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

/** Uncompressed (x, y) affine coords of a P-256 public key, 32 bytes each. */
export function pubkeyXY(publicKey: KeyObject): { x: Buffer; y: Buffer } {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return { x: Buffer.from(jwk.x, "base64url"), y: Buffer.from(jwk.y, "base64url") };
}

/** The SSH wire encoding of an ecdsa-sha2-nistp256 public key (104 bytes). */
export function sshWirePubkey(publicKey: KeyObject): Buffer {
  const { x, y } = pubkeyXY(publicKey);
  const str = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const q = Buffer.concat([Buffer.from([0x04]), x, y]);
  return Buffer.concat([
    str(Buffer.from("ecdsa-sha2-nistp256")),
    str(Buffer.from("nistp256")),
    str(q),
  ]);
}

/** Raw SHA-256 fingerprint bytes (what `ssh-keygen -lf` base64-encodes). */
export function sshFingerprint(publicKey: KeyObject): Buffer {
  return createHash("sha256").update(sshWirePubkey(publicKey)).digest();
}

/** `ssh-keygen -lf`-style fingerprint string (SHA256:base64, no padding). */
export function sshFingerprintString(publicKey: KeyObject): string {
  return "SHA256:" + sshFingerprint(publicKey).toString("base64").replace(/=+$/, "");
}

/** Top 31 bytes of the fingerprint packed into a Field — the claim value +
 * per-key nullifier the contract asserts. */
export function sshFingerprintField(publicKey: KeyObject): Fr {
  const fp = sshFingerprint(publicKey);
  return new Fr(BigInt("0x" + fp.subarray(0, 31).toString("hex")));
}

/** NIST P-256 curve order. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Normalize an ECDSA signature to low-s (s <= n/2). Noir's verify_signature
 * rejects high-s to prevent malleability, but not every signer emits low-s. */
function normalizeLowS(sig: Buffer): Buffer {
  const r = sig.subarray(0, 32);
  let s = BigInt("0x" + sig.subarray(32, 64).toString("hex"));
  if (s > P256_N / 2n) s = P256_N - s;
  const sBytes = Buffer.from(s.toString(16).padStart(64, "0"), "hex");
  return Buffer.concat([r, sBytes]);
}

/**
 * Sign the account-binding message and pack the SshVerifier capsule blob:
 * pubkey_x(32) ‖ pubkey_y(32) ‖ signature r‖s(64), one byte per field.
 * `account` is the aztec address string ("0x" + 64 hex).
 */
export function buildSshBlob(key: SshKey, account: string): Fr[] {
  const { x, y } = pubkeyXY(key.publicKey);
  const message = Buffer.from(`Voice binds ${account}`);
  // ieee-p1363 => raw r‖s (64 bytes), SHA-256 digest — matches verify_signature.
  const signature = normalizeLowS(
    sign("sha256", message, { key: key.privateKey, dsaEncoding: "ieee-p1363" }),
  );
  return [...x, ...y, ...signature].map((b) => new Fr(BigInt(b)));
}
