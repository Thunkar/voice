/**
 * SSH-key ownership proof material for the SshVerifier contract (Node/test side).
 *
 * The armored-blob parsing + capsule packing live in the browser-safe shared lib
 * `packages/contracts/lib/ssh.ts` (re-exported here so tests keep one import).
 * This file adds the Node-only bits: the SHA-256 fingerprint (node:crypto) and
 * generating a real `ssh-keygen -Y sign` signature to feed the integration test.
 *
 * Key type is `ecdsa-sha2-nistp256` (NIST P-256) — a GitHub-supported SSH key
 * type Noir's std `ecdsa_secp256r1` verifies natively. A real user signs with
 *   printf 'Voice binds 0x<account>' > voice.txt
 *   ssh-keygen -Y sign -n voice -f ~/.ssh/id_ecdsa voice.txt   # -> voice.txt.sig
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Fr } from "@aztec/foundation/curves/bn254";

export {
  parseSshSig,
  buildSshBlob,
  buildEd25519Capsule,
  buildRsaCapsule,
  RSA_SUPPORTED_BITS,
  SSH_NAMESPACE,
  type ParsedSshSig,
  type ParsedEcdsaSig,
  type ParsedEd25519Sig,
  type ParsedRsaSig,
} from "../packages/contracts/lib/ssh.ts";

/** Raw SHA-256 fingerprint of the ssh-wire public key (what `ssh-keygen -lf`
 * base64-encodes). */
export function sshFingerprint(pubkeyWire: Buffer): Buffer {
  return createHash("sha256").update(pubkeyWire).digest();
}

/** `ssh-keygen -lf`-style fingerprint string (SHA256:base64, no padding). */
export function sshFingerprintString(pubkeyWire: Buffer): string {
  return "SHA256:" + sshFingerprint(pubkeyWire).toString("base64").replace(/=+$/, "");
}

/** Top 31 bytes of the fingerprint packed into a Field — the per-key nullifier
 * (unique_id) the contract computes and asserts. */
export function sshFingerprintField(pubkeyWire: Buffer): Fr {
  return new Fr(BigInt("0x" + sshFingerprint(pubkeyWire).subarray(0, 31).toString("hex")));
}

// ---------------------------------------------------------------------------
// Node-only test helpers: generate a key and a real signature via ssh-keygen.
// ---------------------------------------------------------------------------

export interface SshKey {
  dir: string;
  keyPath: string;
  pubkeyWire: Buffer;
}

/** A fresh SSH keypair on disk (test helper). `type` picks the curve:
 * "ecdsa" (P-256, SshVerifier) or "ed25519" (SshEd25519Verifier). Clean up with
 * cleanupSshKey. */
export function makeSshKey(type: "ecdsa" | "ed25519" | "rsa" = "ecdsa"): SshKey {
  const dir = mkdtempSync(join(tmpdir(), "voice-ssh-"));
  const keyPath = join(dir, "id");
  const args: Record<typeof type, string[]> = {
    ecdsa: ["-t", "ecdsa", "-b", "256"],
    ed25519: ["-t", "ed25519"],
    rsa: ["-t", "rsa", "-b", "3072"],
  };
  execFileSync("ssh-keygen", [...args[type], "-N", "", "-C", "voice-test", "-f", keyPath], {
    stdio: "ignore",
  });
  const pub = readFileSync(keyPath + ".pub", "utf8").trim().split(/\s+/)[1];
  return { dir, keyPath, pubkeyWire: Buffer.from(pub, "base64") };
}

/** Sign "Voice binds <account>" with `ssh-keygen -Y sign -n voice` and return the
 * armored SSHSIG — exactly what a real user would paste. */
export function signBinding(key: SshKey, account: string): string {
  const msgPath = join(key.dir, "msg.txt");
  writeFileSync(msgPath, `Voice binds ${account}`);
  rmSync(msgPath + ".sig", { force: true }); // ssh-keygen -Y sign won't overwrite
  execFileSync("ssh-keygen", ["-Y", "sign", "-n", "voice", "-f", key.keyPath, msgPath], {
    stdio: "ignore",
  });
  return readFileSync(msgPath + ".sig", "utf8");
}

export function cleanupSshKey(key: SshKey): void {
  rmSync(key.dir, { recursive: true, force: true });
}
