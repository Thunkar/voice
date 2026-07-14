/**
 * Org-claim proof pipeline (StealthNote-style): builds a Google-shaped RS256
 * JWT signed by a test RSA key, generates witness inputs (noir-jwt), executes
 * the org_jwt circuit, and produces an UltraHonk proof + recursive artifacts
 * (vk fields, proof fields, vk hash) ready for in-contract verification.
 *
 * Used by the integration tests (proof bound to a live account) and as a CLI
 * to print sizes / write a fixture:  node scripts/org_proof.ts
 *
 * In production the JWT comes from Google sign-in (the app sets the OIDC
 * `nonce` to poseidon2(account, salt)) and the proof is generated in-browser;
 * this module is the reference implementation of that flow.
 */
import { generateKeyPairSync, createSign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createRequire } from "node:module";

import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";

// noir-jwt's ESM dist uses extensionless relative imports Node can't resolve;
// the CJS build works.
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
const { generateInputs } = require("noir-jwt");
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";
import { Fr } from "@aztec/foundation/curves/bn254";
import { keyHashFromModulus } from "./jwk_hash.ts";

const circuitPath = (name: string) =>
  join(import.meta.dirname, "..", "packages", "circuits", name, "target", `${name}.json`);
const CIRCUIT_PATH = circuitPath("org_jwt");

const MAX_PARTIAL_DATA_LENGTH = 640;
const MAX_DOMAIN_LENGTH = 31;

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function splitBigIntToChunks(value: bigint, chunkBits: bigint, numChunks: number): bigint[] {
  const chunks: bigint[] = [];
  const mask = (1n << chunkBits) - 1n;
  for (let i = 0; i < numChunks; i++) {
    chunks.push((value >> (chunkBits * BigInt(i))) & mask);
  }
  return chunks;
}

export interface TestJwtParams {
  /** The Aztec account the claim is bound to (public input of the circuit). */
  account: Fr;
  /** Blinds the account in the Google-visible nonce. */
  accountSalt: Fr;
  email?: string;
  sub?: string;
  /** Microsoft-shaped tokens: no email_verified claim. */
  omitEmailVerified?: boolean;
  /** RSA keypair standing in for a Google JWKS key. */
  privateKey?: KeyObject;
  publicKey?: KeyObject;
}

export function makeTestRsaKey() {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

/** Builds a Google-shaped id_token signed with the test key. */
export async function buildTestJwt(params: TestJwtParams) {
  const { account, accountSalt } = params;
  const email = params.email ?? "grego@aztec-labs.com";
  const sub = params.sub ?? "112233445566778899000";
  const keys = params.privateKey
    ? { privateKey: params.privateKey!, publicKey: params.publicKey! }
    : makeTestRsaKey();

  const nonce = (await poseidon2Hash([account, accountSalt])).toBigInt().toString();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "voice-test-key" };
  const payload: Record<string, unknown> = {
    iss: params.omitEmailVerified
      ? "https://login.microsoftonline.com/tenant/v2.0"
      : "https://accounts.google.com",
    aud: "voice-dev.apps.googleusercontent.com",
    sub,
    hd: email.split("@")[1],
    email,
    ...(params.omitEmailVerified ? {} : { email_verified: true }),
    nonce,
    iat: now,
    exp: now + 3600,
  };
  const signedData = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signedData);
  const signature = signer.sign(keys.privateKey);
  return {
    jwt: `${signedData}.${b64url(signature)}`,
    publicJwk: keys.publicKey.export({ format: "jwk" }) as JsonWebKey,
    email,
    sub,
  };
}

export interface OrgProofArtifacts {
  vkAsFields: string[];
  proofAsFields: string[];
  /** [account, pubkey_hash, domain_packed, nullifier] */
  publicInputs: string[];
  vkHash: string;
  pubkeyHash: string;
  domainPacked: string;
  nullifier: string;
}

/** Executes the org_jwt circuit for `jwt` and proves it with UltraHonk. */
export async function generateOrgProof(params: {
  account: Fr;
  accountSalt: Fr;
  jwt: string;
  publicJwk: JsonWebKey;
  domain: string;
  /** Circuit crate name; defaults to the Google-shaped org_jwt. */
  circuit?: string;
}): Promise<OrgProofArtifacts> {
  const circuit = JSON.parse(readFileSync(circuitPath(params.circuit ?? "org_jwt"), "utf8"));

  // Precompute keys must all exist in the payload (MS tokens lack email_verified).
  const payloadJson = JSON.parse(
    Buffer.from(params.jwt.split(".")[1], "base64url").toString(),
  ) as Record<string, unknown>;
  const jwtInputs = await generateInputs({
    jwt: params.jwt,
    pubkey: params.publicJwk,
    maxSignedDataLength: MAX_PARTIAL_DATA_LENGTH,
    shaPrecomputeTillKeys: ["sub", "email", "email_verified", "nonce"].filter(
      (k) => k in payloadJson,
    ),
  });

  // noir-jwt's JS targets noir-bignum 0.8 (redc exponent offset +4); our
  // vendored circuit deps use bignum 0.10 which defines
  // redc_param = (1 << (2*modulus_bits + 6)) / modulus. Recompute.
  const modulus = BigInt(
    "0x" + Buffer.from(params.publicJwk.n!, "base64url").toString("hex"),
  );
  const redcParam = (1n << (2n * 2048n + 6n)) / modulus;
  jwtInputs.redc_params_limbs = splitBigIntToChunks(redcParam, 120n, 18).map((c) =>
    c.toString(),
  );

  const domainBytes = new TextEncoder().encode(params.domain);
  if (domainBytes.length > MAX_DOMAIN_LENGTH) throw new Error("domain too long");
  const domainStorage = Array.from(domainBytes).concat(
    new Array(MAX_DOMAIN_LENGTH - domainBytes.length).fill(0),
  );

  const noir = new Noir(circuit);
  const inputs: Record<string, unknown> = {
    partial_data: jwtInputs.partial_data,
    partial_hash: jwtInputs.partial_hash,
    full_data_length: jwtInputs.full_data_length,
    base64_decode_offset: jwtInputs.base64_decode_offset,
    jwt_pubkey_modulus_limbs: jwtInputs.pubkey_modulus_limbs,
    jwt_pubkey_redc_params_limbs: jwtInputs.redc_params_limbs,
    jwt_signature_limbs: jwtInputs.signature_limbs,
    account: params.account.toString(),
    account_salt: params.accountSalt.toString(),
  };
  inputs.domain = { storage: domainStorage, len: domainBytes.length };
  const { witness, returnValue } = await noir.execute(inputs as never);

  const api = await Barretenberg.new({ threads: 8 });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    // no-zk: PROOF_TYPE_HONK's recursion constraint expects the 410-field
    // non-ZK proof shape. The inner proof is a private input to the contract
    // proof (never published), so the ZK variant would buy nothing.
    const proofData = await backend.generateProof(witness, {
      verifierTarget: "noir-recursive-no-zk",
    });
    const artifacts = await backend.generateRecursiveProofArtifacts(
      proofData.proof,
      proofData.publicInputs.length,
      { verifierTarget: "noir-recursive-no-zk" },
    );
    // bb.js leaves proofAsFields unimplemented; UltraHonk proof bytes ARE
    // field elements (32-byte chunks, public inputs kept separate).
    const proofAsFields: string[] = [];
    for (let i = 0; i < proofData.proof.length; i += 32) {
      proofAsFields.push(
        "0x" + Buffer.from(proofData.proof.slice(i, i + 32)).toString("hex"),
      );
    }
    const [pubkeyHash, domainPacked, nullifier] = returnValue as [string, string, string];
    return {
      vkAsFields: artifacts.vkAsFields,
      proofAsFields,
      publicInputs: proofData.publicInputs,
      vkHash: artifacts.vkHash,
      pubkeyHash,
      domainPacked,
      nullifier,
    };
  } finally {
    await api.destroy();
  }
}

/** VK data only (fast — no witness/proof). Used by the deploy script. */
export async function getOrgCircuitVkHash(name = "org_jwt"): Promise<string> {
  const circuit = JSON.parse(readFileSync(circuitPath(name), "utf8"));
  const api = await Barretenberg.new({ threads: 8 });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    // proof/numPublicInputs are unused by the implementation — it only derives the VK.
    const artifacts = await backend.generateRecursiveProofArtifacts(new Uint8Array(), 4, {
      verifierTarget: "noir-recursive-no-zk",
    });
    return artifacts.vkHash;
  } finally {
    await api.destroy();
  }
}

/**
 * Poseidon2 hashes (circuit-equivalent, verified) of the RS256 keys served at
 * a provider's JWKS endpoint — what `OrgVerifier.add_signing_key` expects.
 */
export async function jwksKeyHashes(jwksUrl: string): Promise<Fr[]> {
  const res = await fetch(jwksUrl);
  const { keys } = (await res.json()) as { keys: Array<{ n: string; alg?: string; kty: string }> };
  const rs256 = keys.filter((k) => k.kty === "RSA" && (!k.alg || k.alg === "RS256"));
  return Promise.all(
    rs256.map((k) =>
      keyHashFromModulus(BigInt("0x" + Buffer.from(k.n, "base64url").toString("hex"))),
    ),
  );
}

export async function googleJwksKeyHashes(): Promise<Fr[]> {
  return jwksKeyHashes("https://www.googleapis.com/oauth2/v3/certs");
}

/** One-stop helper for tests: fresh key, JWT bound to `account`, proof. */
export async function generateOrgClaim(account: Fr, domain = "aztec-labs.com", sub?: string) {
  const accountSalt = Fr.random();
  const { jwt, publicJwk } = await buildTestJwt({
    account,
    accountSalt,
    email: `someone@${domain}`,
    sub,
  });
  return generateOrgProof({ account, accountSalt, jwt, publicJwk, domain });
}

// ── CLI: print sizes + a sample run ─────────────────────────────────
if (process.argv[1]?.endsWith("org_proof.ts")) {
  const account = new Fr(0x1234n);
  const artifacts = await generateOrgClaim(account);
  console.log("vk fields:      ", artifacts.vkAsFields.length);
  console.log("proof fields:   ", artifacts.proofAsFields.length);
  console.log("public inputs:  ", artifacts.publicInputs.length, artifacts.publicInputs);
  console.log("vk hash:        ", artifacts.vkHash);
  console.log("pubkey hash:    ", artifacts.pubkeyHash);
  console.log("domain packed:  ", artifacts.domainPacked);
  console.log("nullifier:      ", artifacts.nullifier);
}
