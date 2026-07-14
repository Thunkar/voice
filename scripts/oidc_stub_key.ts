/**
 * Persistent RSA key for the local OIDC stub ("fake Google"). Shared by the
 * stub server (signs id_tokens) and the deploy script (attests the key's
 * poseidon hash with the OrgVerifier on local networks).
 */
import { generateKeyPairSync, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Fr } from "@aztec/foundation/curves/bn254";
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";

const KEY_DIR = join(import.meta.dirname, "..", ".oidc-stub");
const KEY_PATH = join(KEY_DIR, "key.pem");

export function getOrCreateStubKey(): { privateKey: KeyObject; publicKey: KeyObject } {
  if (existsSync(KEY_PATH)) {
    const privateKey = createPrivateKey(readFileSync(KEY_PATH));
    return { privateKey, publicKey: createPublicKey(privateKey) };
  }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  mkdirSync(KEY_DIR, { recursive: true });
  writeFileSync(KEY_PATH, privateKey.export({ type: "pkcs8", format: "pem" }));
  return { privateKey, publicKey };
}

/** Circuit-equivalent poseidon2 hash of the stub key's modulus limbs. */
export async function stubKeyHash(): Promise<Fr> {
  const { publicKey } = getOrCreateStubKey();
  const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey;
  const modulus = BigInt("0x" + Buffer.from(jwk.n!, "base64url").toString("hex"));
  const mask = (1n << 120n) - 1n;
  const limbs: Fr[] = [];
  for (let i = 0; i < 18; i++) {
    limbs.push(new Fr((modulus >> (120n * BigInt(i))) & mask));
  }
  return poseidon2Hash(limbs);
}
