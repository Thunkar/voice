/**
 * Browser-side OIDC-claim pipeline (the production twin of scripts/org_proof.ts),
 * parameterized over the provider (Google / Microsoft / Apple — on local
 * networks the OIDC stub plays all three):
 *
 *   1. `startSignIn` opens the provider in a popup with
 *      `nonce = poseidon2(account, salt)` — the JWT is bound to the Aztec
 *      account before it even exists.
 *   2. The oauth-callback page posts the id_token back.
 *   3. `proveOidcClaim` fetches the provider's JWKS, builds witness inputs
 *      (noir-jwt), executes the provider's circuit (noir_js) and proves it
 *      with UltraHonk (bb.js wasm) — all in the browser, nothing leaves the
 *      device.
 *   4. The caller sends Voice.claim (or register_with_claim) with the proof
 *      blob in a capsule.
 */
import { Fr } from "@aztec/aztec.js/fields";
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { Noir } from "@noir-lang/noir_js";
import { generateInputs } from "noir-jwt";

import type { Deployment, OidcCircuit, OidcProviderName } from "./deployment.ts";

/** Which proof circuit a provider runs. Both prove a workplace *domain*:
 * Google asserts email_verified + domain (org_jwt); Microsoft is the
 * email_verified-less fork (org_jwt_ms). */
export function providerCircuit(provider: OidcProviderName): OidcCircuit {
  return provider === "microsoft" ? "org_jwt_ms" : "org_jwt";
}

const loadCircuit = (circuit: OidcCircuit) => {
  switch (circuit) {
    case "org_jwt":
      return import("@voice/circuits/org_jwt");
    case "org_jwt_ms":
      return import("@voice/circuits/org_jwt_ms");
  }
};

const MAX_PARTIAL_DATA_LENGTH = 640;
const MAX_DOMAIN_LENGTH = 31;

export interface OidcResult {
  idToken: string;
  salt: Fr;
}

export type OrgClaimPhase = "keys" | "witness" | "prove" | "send";

/**
 * Opens the provider sign-in popup. Resolves with the id_token once the
 * callback page reports back (rejects if the popup closes without one).
 */
export function startSignIn(
  deployment: Deployment,
  account: Fr,
  provider: OidcProviderName = "google",
): Promise<OidcResult> {
  const oidc = deployment.oidc[provider];
  const salt = Fr.random();
  const state = Fr.random().toString().slice(0, 18);

  return new Promise((resolve, reject) => {
    void (async () => {
      const nonce = (await poseidon2Hash([account, salt])).toBigInt().toString();
      const url = new URL(oidc.authUrl);
      url.searchParams.set("client_id", oidc.clientId);
      url.searchParams.set("response_type", "id_token");
      url.searchParams.set("scope", "openid email");
      url.searchParams.set("redirect_uri", `${window.location.origin}/oauth-callback.html`);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("state", state);
      // NOTE Apple quirk: with the email scope Apple requires
      // response_mode=form_post, which a static callback page cannot receive.
      // The local stub answers the implicit flow for all providers; a real
      // Apple deployment needs a form_post-capable callback (documented as a
      // testnet gap).

      const popup = window.open(url.toString(), "voice-oidc", "width=420,height=560");
      if (!popup) {
        reject(new Error("Popup blocked — allow popups to verify your claim"));
        return;
      }

      // COOP (needed for multithreaded proving) severs window.opener across the
      // provider's cross-origin hop: the callback can't postMessage back, AND —
      // critically — `popup.closed` is unreliable (a cross-origin popup is
      // disowned from the opener and reports `closed === true` while still
      // open, which would falsely "cancel" a sign-in ~instantly). So we don't
      // touch `popup.closed` at all. The callback stashes the response in
      // localStorage (shared per-origin) *before* it closes, so completion is
      // detected two ways: the relay poll (success) and focus returning to this
      // window with no token (the user closed/cancelled), plus a timeout backstop.
      const storageKey = `voice:oidc:${state}`;
      const armFocusAt = Date.now() + 800; // ignore the open-time focus flicker
      let settled = false;

      const cleanup = () => {
        clearInterval(poll);
        clearTimeout(timer);
        window.removeEventListener("focus", onFocus);
      };
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const consume = (): boolean => {
        const hash = localStorage.getItem(storageKey);
        if (!hash) return false;
        localStorage.removeItem(storageKey);
        const idToken = new URLSearchParams(hash.replace(/^#/, "")).get("id_token");
        done(() =>
          idToken
            ? resolve({ idToken, salt })
            : reject(new Error("Sign-in returned no id_token")),
        );
        return true;
      };
      const onFocus = () => {
        if (Date.now() < armFocusAt) return;
        // Give the callback's write a beat to land before deciding it's a cancel.
        setTimeout(() => {
          if (!consume()) {
            done(() => {
              try {
                popup.close();
              } catch {
                /* cross-origin close may throw — ignore */
              }
              reject(new Error("Sign-in window closed"));
            });
          }
        }, 1200);
      };

      const poll = setInterval(consume, 250);
      const timer = setTimeout(
        () =>
          done(() => {
            try {
              popup.close();
            } catch {
              /* ignore */
            }
            reject(new Error("Sign-in timed out"));
          }),
        3 * 60_000,
      );
      window.addEventListener("focus", onFocus);
    })();
  });
}

export function decodeJwtPayload(idToken: string): Record<string, unknown> & { email?: string } {
  return JSON.parse(atob(idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
}

function splitBigIntToChunks(value: bigint, chunkBits: bigint, numChunks: number): bigint[] {
  const chunks: bigint[] = [];
  const mask = (1n << chunkBits) - 1n;
  for (let i = 0; i < numChunks; i++) {
    chunks.push((value >> (chunkBits * BigInt(i))) & mask);
  }
  return chunks;
}

export interface OidcProofBlob {
  /** vk ‖ proof ‖ [pubkey_hash, claim_value, nullifier] — the capsule payload. */
  blob: Fr[];
  /** The verified claim value: packed domain (Google/MS) or 1 (Apple). */
  claimValue: Fr;
  /** Human-readable label of what was proven (domain, or "Apple account"). */
  label: string;
}

/** Generates the OIDC proof in-browser. Slow-ish (~10-60s wasm); report phases. */
export async function proveOidcClaim(
  deployment: Deployment,
  account: Fr,
  { idToken, salt }: OidcResult,
  provider: OidcProviderName = "google",
  onPhase?: (phase: OrgClaimPhase) => void,
): Promise<OidcProofBlob> {
  const circuit = providerCircuit(provider);
  const payload = decodeJwtPayload(idToken);
  const email = payload.email as string | undefined;
  const domain = email?.split("@")[1];
  if (!domain) {
    throw new Error("The sign-in token carries no email — workplace cannot be proven");
  }

  // Provider public key: pick the JWKS entry matching the JWT's kid.
  onPhase?.("keys");
  const header = JSON.parse(atob(idToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
  const oidc = deployment.oidc[provider];
  const jwks = (await (await fetch(oidc.jwksUrl)).json()) as {
    keys: Array<JsonWebKey & { kid?: string }>;
  };
  const jwk =
    jwks.keys.find((k) => k.kid === header.kid) ??
    jwks.keys.find((k) => k.kty === "RSA");
  if (!jwk) throw new Error("No RSA key in provider JWKS");

  onPhase?.("witness");
  const jwtInputs = await generateInputs({
    jwt: idToken,
    pubkey: jwk,
    maxSignedDataLength: MAX_PARTIAL_DATA_LENGTH,
    // Only precompute up to claims the token actually carries — MS tokens
    // have no email_verified, Apple's shape varies (matches scripts/org_proof.ts).
    shaPrecomputeTillKeys: ["sub", "email", "email_verified", "nonce"].filter(
      (k) => k in payload,
    ),
  });
  // bignum 0.10 redc params (see scripts/org_proof.ts for the story).
  const nBytes = Uint8Array.from(atob(jwk.n!.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
  const modulus = BigInt(
    "0x" + Array.from(nBytes, (b) => b.toString(16).padStart(2, "0")).join(""),
  );
  const redcParam = (1n << (2n * 2048n + 6n)) / modulus;
  jwtInputs.redc_params_limbs = splitBigIntToChunks(redcParam, 120n, 18).map((c) =>
    c.toString(),
  );

  const baseInputs = {
    partial_data: jwtInputs.partial_data!,
    partial_hash: jwtInputs.partial_hash!,
    full_data_length: jwtInputs.full_data_length!,
    base64_decode_offset: jwtInputs.base64_decode_offset,
    jwt_pubkey_modulus_limbs: jwtInputs.pubkey_modulus_limbs,
    jwt_pubkey_redc_params_limbs: jwtInputs.redc_params_limbs,
    jwt_signature_limbs: jwtInputs.signature_limbs,
    account: account.toString(),
    account_salt: salt.toString(),
  };
  const domainBytes = new TextEncoder().encode(domain);
  if (domainBytes.length > MAX_DOMAIN_LENGTH) throw new Error("Domain too long");
  const domainStorage = Array.from(domainBytes).concat(
    new Array(MAX_DOMAIN_LENGTH - domainBytes.length).fill(0),
  );
  const inputs = { ...baseInputs, domain: { storage: domainStorage, len: domainBytes.length } };

  const circuitModule = (await loadCircuit(circuit)).default;
  const noir = new Noir(circuitModule as never);
  const { witness, returnValue } = await noir.execute(inputs as never);

  onPhase?.("prove");
  const api = await Barretenberg.new({
    threads: Math.min(navigator.hardwareConcurrency || 4, 8),
  });
  try {
    const backend = new UltraHonkBackend((circuitModule as { bytecode: string }).bytecode, api);
    const proofData = await backend.generateProof(witness, {
      verifierTarget: "noir-recursive-no-zk",
    });
    const proofAsFields: Fr[] = [];
    for (let i = 0; i < proofData.proof.length; i += 32) {
      proofAsFields.push(Fr.fromBuffer(Buffer.from(proofData.proof.slice(i, i + 32))));
    }
    const vkResult = await backend.getVerificationKey({
      verifierTarget: "noir-recursive-no-zk",
    });
    const vkAsFields: Fr[] = [];
    for (let i = 0; i < vkResult.length; i += 32) {
      vkAsFields.push(Fr.fromBuffer(Buffer.from(vkResult.slice(i, i + 32))));
    }
    const [pubkeyHash, claimValue, nullifier] = (returnValue as [string, string, string]).map(
      (v) => Fr.fromString(v),
    );
    onPhase?.("send");
    return {
      blob: [...vkAsFields, ...proofAsFields, pubkeyHash, claimValue, nullifier],
      claimValue,
      label: domain,
    };
  } finally {
    await api.destroy();
  }
}
