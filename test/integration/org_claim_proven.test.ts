/**
 * The honest-mode validation of the org verifier: one sponsored `claim` tx
 * executed by a wallet with REAL client-side proving (ClientIVC). This is the
 * only tier where `std::verify_proof_with_type` is actually enforced — with
 * proving disabled the recursion constraint is witness-only.
 *
 * Also proves the negative: a tampered inner proof must fail.
 *
 * Slow (full IVC proving). Run explicitly:
 *   npx vitest run --root test/integration org_claim_proven
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EmbeddedWallet } from "@aztec/wallets/embedded";
import { Fr } from "@aztec/aztec.js/fields";
import { NO_FROM } from "@aztec/aztec.js/account";
import { getInitialTestAccountsData } from "@aztec/accounts/testing";
import { createFundedInitializerlessAccounts } from "@aztec/wallets/testing";
import { deriveMasterMessageSigningSecretKey } from "@aztec/stdlib/keys";
import { deriveKeys } from "@aztec/aztec.js/keys";
import { getContractInstanceFromInstantiationParams } from "@aztec/stdlib/contract";
import { Capsule } from "@aztec/stdlib/tx";
import type { AztecAddress } from "@aztec/aztec.js/addresses";

import {
  setupLocalNetwork,
  type LocalNetwork,
} from "../../lib/aztec-kit/testing/index.ts";
import {
  VoiceContract,
  VoiceContractArtifact,
} from "../../packages/contracts/artifacts/Voice.ts";
import {
  OrgVerifierContract,
  OrgVerifierContractArtifact,
} from "../../packages/contracts/artifacts/OrgVerifier.ts";
import {
  makeTestRsaKey,
  buildTestJwt,
  generateOrgProof,
  type OrgProofArtifacts,
} from "../../scripts/org_proof.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x0763n);
const ORG_CLAIM_TYPE = 3n;
const DOMAIN = "aztec-labs.com";
const PROOF_CAPSULE_SLOT = new Fr(1n);

const CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 100n,
  wei_per_db: 10n ** 15n,
};

let network: LocalNetwork;
let adminWallet: EmbeddedWallet;
let userWallet: EmbeddedWallet;
let admin: AztecAddress;
let bob: AztecAddress;
let voiceAdmin: VoiceContract;
let voice: VoiceContract;
let orgVerifierAddress: AztecAddress;
const rsaKey = makeTestRsaKey();

function claimOpts(user: AztecAddress, artifacts: OrgProofArtifacts, tamper = false) {
  const blob = [
    ...artifacts.vkAsFields,
    ...artifacts.proofAsFields,
    artifacts.pubkeyHash,
    artifacts.domainPacked,
    artifacts.nullifier,
  ].map((f) => Fr.fromString(f));
  if (tamper) {
    // flip a proof field (index 115 + 200 lands mid-proof)
    blob[315] = new Fr(blob[315].toBigInt() ^ 1n);
  }
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, orgVerifierAddress],
    capsules: [new Capsule(orgVerifierAddress, PROOF_CAPSULE_SLOT, blob, user)],
  };
}

async function proveOrgClaim(account: AztecAddress, sub: string) {
  const accountSalt = Fr.random();
  const { jwt, publicJwk } = await buildTestJwt({
    account: new Fr(account.toBigInt()),
    accountSalt,
    email: `someone@${DOMAIN}`,
    sub,
    privateKey: rsaKey.privateKey,
    publicKey: rsaKey.publicKey,
  });
  return generateOrgProof({
    account: new Fr(account.toBigInt()),
    accountSalt,
    jwt,
    publicJwk,
    domain: DOMAIN,
  });
}

beforeAll(async () => {
  const [testAccount] = await getInitialTestAccountsData();
  admin = testAccount.address;

  const { publicKeys } = await deriveKeys(VOICE_SECRET);
  const instance = await getContractInstanceFromInstantiationParams(VoiceContractArtifact, {
    constructorArgs: [admin, CONFIG],
    salt: VOICE_SALT,
    publicKeys,
    deployer: admin,
  });

  network = await setupLocalNetwork({ fundedAddresses: [admin, instance.address] });

  // Admin wallet: proving OFF (fast setup txs).
  adminWallet = await EmbeddedWallet.create(network.node, { ephemeral: true });
  await createFundedInitializerlessAccounts(adminWallet, [testAccount]);

  const deployVoice = VoiceContract.deploy(adminWallet, admin, CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  await adminWallet.registerContract(await deployVoice.getInstance(), VoiceContractArtifact, VOICE_SECRET);
  ({ contract: voiceAdmin } = await deployVoice.send({ from: admin }));

  const probe = await proveOrgClaim(admin, "999");
  const deployOrg = OrgVerifierContract.deploy(adminWallet, admin, Fr.fromString(probe.vkHash), {
    deployer: admin,
    salt: new Fr(0x0764n),
  });
  const orgInstance = await deployOrg.getInstance();
  orgVerifierAddress = orgInstance.address;
  await adminWallet.registerContract(orgInstance, OrgVerifierContractArtifact);
  const { contract: orgAdmin } = await deployOrg.send({ from: admin });
  await orgAdmin.methods.add_signing_key(Fr.fromString(probe.pubkeyHash)).send({ from: admin });
  await voiceAdmin.methods
    .set_verifier(ORG_CLAIM_TYPE, orgVerifierAddress, 150n)
    .send({ from: admin });

  // User wallet: REAL PROOFS.
  userWallet = await EmbeddedWallet.create(network.node, {
    ephemeral: true,
    pxe: { proverEnabled: true },
  });
  const voiceInstance = await network.node.getContract(voiceAdmin.address);
  await userWallet.registerContract(voiceInstance!, VoiceContractArtifact);
  await userWallet.registerContract(orgInstance, OrgVerifierContractArtifact);
  voice = VoiceContract.at(voiceAdmin.address, userWallet);

  const secret = Fr.random();
  const account = await userWallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  bob = account.address;
  // Registration also runs with real proofs — part of the validation.
  await voice.methods
    .register(bob, [new Fr(0x626f62n), new Fr(0n)])
    .send({ from: NO_FROM, sendMessagesAs: bob, additionalScopes: [bob, voice.address] });
}, 1_800_000);

afterAll(async () => {
  await network?.stop();
});

describe("Org claim under REAL client-side proving (ClientIVC)", () => {
  it("proves and lands a claim containing an in-circuit UltraHonk verification", async () => {
    const artifacts = await proveOrgClaim(bob, "112233445566778899000");

    await voice.methods
      .claim(bob, ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
      .send(claimOpts(bob, artifacts));

    const { result } = await voice.methods.get_balance(bob).simulate({ from: bob });
    expect(BigInt(result.toString())).toBe(CONFIG.register_grant + 150n);
  }, 1_800_000);

  it("a tampered inner proof cannot be proven", async () => {
    const artifacts = await proveOrgClaim(bob, "77777777777777777777");
    await expect(
      voice.methods
        .claim(bob, ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
        .send(claimOpts(bob, artifacts, /*tamper=*/ true)),
    ).rejects.toThrow();
  }, 1_800_000);
});
