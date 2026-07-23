/**
 * Browser twin of scripts/zkpassport_fixture.ts: drives the real
 * `@zkpassport/sdk` to get a `mode: "compressed"` outer proof from the
 * ZKPassport app, then assembles the capsule blob Voice's ZkPassportVerifier
 * consumes. Unlike the OIDC flow (in-browser proving), the proof is generated
 * on the user's phone — so the UI shows a QR/link and waits.
 *
 * Country (`nationality`) discloses the passport nationality; age proves ≥18.
 * Both `.bind("user_address", account)` so the proof can't be replayed under
 * another account.
 */
import { Fr } from "@aztec/foundation/curves/bn254";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { ZKPassport, NullifierType } from "@zkpassport/sdk";
import {
  getProofData,
  getNumberOfPublicInputs,
  ultraVkToFields,
} from "@zkpassport/utils";
import { del } from "idb-keyval";

import type { Deployment, ZkPassportQuery } from "./deployment.ts";

export type ZkPassportPhase = "request" | "scan" | "prove" | "send";

export interface ZkPassportProof {
  /** vk(115) ‖ proof(458) ‖ public_inputs(10) = 583 fields → capsule slot 1. */
  blob: Fr[];
  /** Country claim only: mask(90) ‖ disclosedBytes(90) = 180 fields → slot 2. */
  discloseTail?: Fr[];
  /** 1 for age (marker), packed alpha-3 for nationality. */
  claimValue: bigint;
  /** Badge label ("18+" / "📍 AUS"). */
  label: string;
}

// TD3 passport nationality: alpha-3 at MRZ bytes [54..57].
const NATIONALITY_INDEX = 54;

function nationalityBytes(disclosed: number[]): number[] {
  return disclosed.slice(NATIONALITY_INDEX, NATIONALITY_INDEX + 3);
}
/** Big-endian pack of the 3 alpha-3 bytes — matches the verifier's claim_value. */
function packNationality(disclosed: number[]): bigint {
  const [a, b, c] = nationalityBytes(disclosed);
  return BigInt(a) * 65536n + BigInt(b) * 256n + BigInt(c);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Fetch the 115-field outer vk for the phone's proof from zkPassport's live
 * circuit host: `circuits2.zkpassport.id/<net>/by-hash/<0xhash>.json` (open CORS;
 * the same source `@zkpassport/registry`'s `RegistryClient` reads).
 *
 * Why not the SDK's `getHostedPackagedCircuitByVkeyHash`: `@zkpassport/utils`
 * still points that helper at the *deprecated* `circuits.zkpassport.id/hashes/…`
 * host, which 404s — and the util then `JSON.parse`s the HTML 404 body into a
 * cryptic `SyntaxError: Unexpected token '<'`. This only bites the recursive
 * `mode: "compressed"` flow (Aztec verifies the outer proof in-circuit, so it
 * needs the full vk); `compressed-evm` never fetches it — it uses
 * `getSolidityVerifierParameters`, and the vk is baked into the Solidity
 * verifier. Collapse back to the one-line util call once it targets circuits2.
 */
async function fetchOuterVk(vkeyHash: string): Promise<string[]> {
  const h = vkeyHash.startsWith("0x") ? vkeyHash : `0x${vkeyHash}`;
  for (const net of ["testnet", "mainnet"]) {
    const res = await fetch(`https://circuits2.zkpassport.id/${net}/by-hash/${h}.json`);
    if (res.ok) {
      const pkg = (await res.json()) as { vkey: string };
      return ultraVkToFields(base64ToBytes(pkg.vkey));
    }
  }
  throw new Error(`zkPassport outer vk ${h} not found on circuits2.zkpassport.id`);
}

/**
 * Evict bb.js's oversized G1 SRS from the shared browser CRS cache.
 *
 * The ZKPassport SDK verifies the outer proof in-browser (inside its own
 * `handleResult`, before it fires `onResult`) using a nested `@aztec/bb.js`
 * verifier initialized at bb's default 2^19-point SRS. Voice's own prover
 * (`voice_client.ts`) bumps bb to `srsSize: 2^21` for its large client-IVC
 * circuit, and bb caches that SRS *uncompressed* (64 B/point → 2^21·64 = 2^27
 * bytes) under the fixed idb-keyval key `g1Data`. Both bb.js copies — ours and
 * the one nested under `@zkpassport/sdk` — share this one physical cache, since
 * idb-keyval hardcodes its DB/store name (`keyval-store`/`keyval`).
 *
 * bb's `CachedNetCrs.init()` then hands the SDK verifier the *whole* 2^27-byte
 * blob while asking for only 2^19 points, and the WASM's `SrsInitSrs` rejects
 * it — `invalid points_buf size … got 256` (2^27 / 2^19 = 256 B/point, vs the
 * 32/64 it expects) — an uncaught rejection that means `onResult` never runs.
 *
 * Deleting the key forces the SDK verifier to fetch its own correctly-sized
 * 2^19 SRS. We re-verify the proof on-chain regardless, so the SDK's local
 * verify is belt-and-suspenders; it just must not crash. Best-effort: any
 * failure (no IndexedDB, etc.) is swallowed. Mirrors bb.js
 * `crs/browser/cached_net_crs.ts` (key `g1Data`) — revisit on a bb bump.
 */
async function evictOversizedG1Crs(): Promise<void> {
  try {
    await del("g1Data");
  } catch {
    // Non-fatal: worst case the SDK verify still hits the size mismatch.
  }
}

/**
 * Run the ZKPassport request for `query`, surface the QR/link via `onUrl`, and
 * resolve once the phone returns the proof.
 */
export async function proveZkPassport(
  deployment: Deployment,
  account: AztecAddress,
  query: ZkPassportQuery,
  cb: { onUrl: (url: string) => void; onPhase?: (p: ZkPassportPhase) => void },
): Promise<ZkPassportProof> {
  const cfg = deployment.zkPassport;
  if (!cfg) throw new Error("zkPassport is not configured on this network");

  // Clear Voice's oversized (2^21) G1 SRS so the SDK's in-browser verifier can
  // load its own 2^19 SRS without a bytes-per-point mismatch. See the helper.
  await evictOversizedG1Crs();

  const zkp = new ZKPassport(cfg.domain);
  const builder = await zkp.request({
    name: "Voice",
    scope: cfg.scope,
    mode: "compressed",
    devMode: cfg.devMode,
    ...(cfg.projectID ? { projectID: cfg.projectID } : {}),
    // Voice's verifier requires nullifier_type == 0.
    uniqueIdentifierType: NullifierType.NON_SALTED,
  });

  let q =
    query === "age" ? builder.gte("age", 18) : builder.disclose("nationality");
  q = q.bind("user_address", account.toString() as `0x${string}`);
  const flow = q.done();

  cb.onPhase?.("request");
  cb.onUrl(flow.url);
  flow.onRequestReceived(() => cb.onPhase?.("scan"));
  flow.onGeneratingProof(() => cb.onPhase?.("prove"));

  return new Promise<ZkPassportProof>((resolve, reject) => {
    flow.onError(reject);
    flow.onResult(async ({ proofs }) => {
      try {
        const outer = proofs.find((p) => p.name?.startsWith("outer"));
        if (!outer?.proof || !outer.name || !outer.vkeyHash) {
          throw new Error("ZKPassport returned no outer proof");
        }
        const numPI = getNumberOfPublicInputs(outer.name);
        const { proof, publicInputs } = getProofData(outer.proof, numPI);
        const vk = await fetchOuterVk(outer.vkeyHash);
        // The verifier consumes slot 1 as a fixed `[Field; 583]` capsule —
        // vk(115) ‖ proof(458) ‖ public_inputs(10). If the phone proved a
        // different outer circuit than the pinned `outer_count_5`, the shape
        // won't add up and the on-chain load silently returns None ("Missing
        // zkpassport proof capsule"). Fail here with the actual shape instead.
        const WANT = { vk: 115, proof: 458, publicInputs: 10 } as const;
        if (
          vk.length !== WANT.vk ||
          proof.length !== WANT.proof ||
          publicInputs.length !== WANT.publicInputs
        ) {
          throw new Error(
            `zkPassport proof shape mismatch for "${outer.name}": ` +
              `vk ${vk.length}/${WANT.vk}, proof ${proof.length}/${WANT.proof}, ` +
              `public inputs ${publicInputs.length}/${WANT.publicInputs}. The verifier ` +
              `expects outer_count_5 (583-field capsule); the phone likely proved a ` +
              `different circuit version than the pinned one.`,
          );
        }
        // The SDK/utils emit field elements as *bare* hex (no `0x`).
        // `Fr.fromString` would reject those (it only takes `0x…` hex or an
        // all-decimal string — and would silently misread an all-digit hex as
        // decimal), so parse them explicitly as hex.
        const blob = [...vk, ...proof, ...publicInputs].map((h) =>
          Fr.fromHexString(h),
        );

        let claimValue = 1n;
        let discloseTail: Fr[] | undefined;
        let label = "18+";
        if (query === "nationality") {
          const committed = Object.assign(
            {},
            ...proofs.map((p) => p.committedInputs ?? {}),
          ) as Record<
            string,
            { discloseMask: number[]; disclosedBytes: number[] }
          >;
          const d = committed["disclose_bytes"];
          if (!d)
            throw new Error(
              "ZKPassport result missing disclose_bytes committed inputs",
            );
          discloseTail = [...d.discloseMask, ...d.disclosedBytes].map(
            (b) => new Fr(BigInt(b)),
          );
          claimValue = packNationality(d.disclosedBytes);
          label = `📍 ${String.fromCharCode(...nationalityBytes(d.disclosedBytes))}`;
        }
        cb.onPhase?.("send");
        resolve({ blob, discloseTail, claimValue, label });
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}
