/**
 * Capture a zkPassport test fixture from the ZKPassport app in **dev mode**
 * (mock "ZKR" passports) — no headless proving stack needed.
 *
 * Usage:
 *   node scripts/zkpassport_fixture.ts age        [boundAddress] [scope] [domain]
 *   node scripts/zkpassport_fixture.ts nationality [boundAddress] [scope] [domain]
 *
 * It builds the exact query Voice uses (constraint + `.bind("user_address", ..)`),
 * prints a link to open in the ZKPassport app, waits for the proof, and writes
 * `test/integration/fixtures/zkpassport-<query>.json` — the fixture
 * `scripts/zkpassport_proof.ts` / the integration tests consume.
 *
 * `boundAddress` MUST be the Aztec account the integration test claims as (a
 * fixed dev address), because the proof is cryptographically bound to it.
 */
import "./env.ts";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

// The @zkpassport ESM builds pull i18n-iso-countries (JSON import without an
// attribute) and `buffer`, which Node 24's strict ESM loader / tsx choke on.
// Their CJS builds load cleanly, so require() them (same trick as org_proof.ts).
const require = createRequire(import.meta.url);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { ZKPassport, NullifierType } = require("@zkpassport/sdk") as {
  ZKPassport: any;
  NullifierType: { NON_SALTED: any; SALTED: any };
};
const { getProofData, getNumberOfPublicInputs, ultraVkToFields } = require("@zkpassport/utils") as {
  getProofData: (proof: string, n: number) => { proof: string[]; publicInputs: string[] };
  getNumberOfPublicInputs: (name: string) => number;
  ultraVkToFields: (bytes: Uint8Array) => string[];
};

/**
 * Fetch the outer vk (115 fields) by hash from zkPassport's **working** host
 * (`circuits2.zkpassport.id/<net>/by-hash/<0xhash>.json`). The SDK's own
 * `getHostedPackagedCircuitByVkeyHash` points at the deprecated
 * `circuits.zkpassport.id/hashes/…` host that 404s — see
 * docs/zkpassport-integration.md ("vk hosting").
 */
async function fetchOuterVkByHash(vkeyHash: string): Promise<string[]> {
  const h = vkeyHash.startsWith("0x") ? vkeyHash : `0x${vkeyHash}`;
  for (const net of ["testnet", "mainnet"]) {
    const res = await fetch(`https://circuits2.zkpassport.id/${net}/by-hash/${h}.json`);
    if (res.ok) {
      const pkg = (await res.json()) as { vkey: string };
      return ultraVkToFields(Buffer.from(pkg.vkey, "base64"));
    }
  }
  throw new Error(`outer vk ${h} not found on circuits2.zkpassport.id (testnet/mainnet)`);
}

const query = (process.argv[2] ?? "age") as "age" | "nationality";
// A fixed dev Aztec address to bind the fixture to (override as arg 3). Use the
// SAME address the integration test derives for its claiming user.
const boundAddress =
  process.argv[3] ?? "0x0000000000000000000000000000000000000000000000000000000000000abc";
// Config via env (registered-project flow). REAL mode + a domain/projectID
// registered on https://dashboard.zkpassport.id is what makes the app submit
// the result back (production verifies the domain against the project's
// allowedOrigins). Keep `scope`/`domain` identical across the age + nationality
// captures — they drive the pinned service scope.
const scope = process.env.ZKP_SCOPE ?? process.argv[4] ?? "voice";
const domain = process.env.ZKP_DOMAIN ?? process.argv[5] ?? "voice.local";
const projectID = process.env.ZKP_PROJECT_ID; // from the dashboard project
// Dev mode uses the ZKR mock passports; set ZKP_DEV_MODE=0 for REAL passports.
// The fixture works either way; the deploy just seeds MockRootRegistry with
// whichever cert/circuit roots the proof carries (printed below).
const devMode = process.env.ZKP_DEV_MODE !== "0";

if (query !== "age" && query !== "nationality") {
  throw new Error(`query must be "age" or "nationality", got "${query}"`);
}

function packNationality(disclosedBytes: number[]): string {
  // TD3 passport nationality: alpha-3 at MRZ bytes [54..57], packed big-endian
  // (== getCountryWeightedSum) — the value the verifier binds to claim_value.
  const [a, b, c] = disclosedBytes.slice(54, 57);
  return String(a * 65536 + b * 256 + c);
}

const zkp = new ZKPassport(domain);
const builder = await zkp.request({
  name: "Voice",
  purpose: query === "age" ? "Prove you are 18 or older" : "Disclose your nationality",
  scope,
  mode: "compressed",
  devMode,
  ...(projectID ? { projectID } : {}),
  // Voice's verifier requires nullifier_type == 0.
  uniqueIdentifierType: NullifierType.NON_SALTED,
});

let q = query === "age" ? builder.gte("age", 18) : builder.disclose("nationality");
q = q.bind("user_address", boundAddress as `0x${string}`);
const { url, onRequestReceived, onProofGenerated, onResult, onError } = q.done();

console.log("\n════════════════════════════════════════════════════════════════");
console.log(` zkPassport fixture: ${query}  (bound to ${boundAddress})`);
console.log(` mode: ${devMode ? "DEV (ZKR mock passports)" : "REAL passport"} · domain: ${domain}${projectID ? ` · project: ${projectID}` : ""}`);
console.log(" Open this link on the phone running the ZKPassport app:\n");
console.log("   " + url + "\n");
console.log(" (or encode it as a QR and scan it). Waiting for the proof…");
console.log("════════════════════════════════════════════════════════════════\n");

type ProofResultLike = {
  name?: string;
  proof?: string;
  vkeyHash?: string;
  version?: string;
  committedInputs?: Record<string, { discloseMask: number[]; disclosedBytes: number[] }>;
};

onRequestReceived(() => console.log("• request received on device"));
onProofGenerated((p: ProofResultLike) => console.log(`• proof generated: ${p.name}`));
onError((e: string) => {
  console.error("zkPassport error:", e);
  process.exit(1);
});

onResult(async ({ proofs, result }: { proofs: ProofResultLike[]; result: Record<string, unknown>; verified: boolean }) => {
  console.log(`• result received; ${proofs.length} proof(s)`);

  const outer = proofs.find((p: ProofResultLike) => p.name?.startsWith("outer"));
  if (!outer?.proof || !outer.name || !outer.vkeyHash) {
    console.error("no outer proof in result; proof names:", proofs.map((p: ProofResultLike) => p.name));
    process.exit(1);
  }

  const numPI = getNumberOfPublicInputs(outer.name);
  const { proof, publicInputs } = getProofData(outer.proof, numPI);

  const vk = await fetchOuterVkByHash(outer.vkeyHash);

  // committedInputs may be spread across the returned proofs — merge them.
  const committed = Object.assign({}, ...proofs.map((p: ProofResultLike) => p.committedInputs ?? {}));

  let claimValue = "1"; // age: binary marker
  let discloseTail: { mask: number[]; disclosedBytes: number[] } | undefined;
  if (query === "nationality") {
    const d = committed["disclose_bytes"] as { discloseMask: number[]; disclosedBytes: number[] } | undefined;
    if (!d) {
      console.error("no disclose_bytes committed inputs found; keys:", Object.keys(committed));
      process.exit(1);
    }
    discloseTail = { mask: d.discloseMask, disclosedBytes: d.disclosedBytes };
    claimValue = packNationality(d.disclosedBytes);
    console.log(`• disclosed nationality → claim_value ${claimValue} (result.nationality=${(result as { nationality?: string }).nationality})`);
  }

  const fixture = {
    query,
    boundAddress,
    proof,
    vk,
    publicInputs,
    vkHash: outer.vkeyHash,
    certRoot: publicInputs[0],
    circuitRoot: publicInputs[1],
    serviceScope: publicInputs[3],
    serviceSubscope: publicInputs[4],
    scopedNullifier: publicInputs[8],
    claimValue,
    ...(discloseTail ? { discloseTail } : {}),
    _meta: { circuit: outer.name, version: outer.version, vkFields: vk.length, proofFields: proof.length },
  };

  const dir = join(import.meta.dirname, "..", "test", "integration", "fixtures");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `zkpassport-${query}.json`);
  writeFileSync(path, JSON.stringify(fixture, null, 2));
  console.log(`\n✓ wrote ${path}`);
  console.log(`  vk ${vk.length} · proof ${proof.length} · publicInputs ${publicInputs.length}`);
  console.log(`  certRoot ${fixture.certRoot}`);
  console.log(`  circuitRoot ${fixture.circuitRoot}`);
  console.log(`  serviceScope ${fixture.serviceScope} · subscope ${fixture.serviceSubscope}`);
  console.log(`  scopedNullifier ${fixture.scopedNullifier}`);
  process.exit(0);
});
