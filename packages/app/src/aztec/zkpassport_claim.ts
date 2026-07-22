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
  getHostedPackagedCircuitByVkeyHash,
  ultraVkToFields,
} from "@zkpassport/utils";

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

  let q = query === "age" ? builder.gte("age", 18) : builder.disclose("nationality");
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
        const packaged = await getHostedPackagedCircuitByVkeyHash(outer.vkeyHash);
        const vk = ultraVkToFields(base64ToBytes(packaged.vkey));
        const blob = [...vk, ...proof, ...publicInputs].map((h) => Fr.fromString(h));

        let claimValue = 1n;
        let discloseTail: Fr[] | undefined;
        let label = "18+";
        if (query === "nationality") {
          const committed = Object.assign(
            {},
            ...proofs.map((p) => p.committedInputs ?? {}),
          ) as Record<string, { discloseMask: number[]; disclosedBytes: number[] }>;
          const d = committed["disclose_bytes"];
          if (!d) throw new Error("ZKPassport result missing disclose_bytes committed inputs");
          discloseTail = [...d.discloseMask, ...d.disclosedBytes].map((b) => new Fr(BigInt(b)));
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
