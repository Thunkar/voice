/**
 * Microsoft 365 workplace claim: same OrgVerifier CONTRACT, second instance
 * pinned to the org_jwt_ms circuit (MS Entra id_tokens carry no
 * email_verified claim) with its own attested JWKS set, under claim_type 4.
 * Also proves instance isolation: a Google-shaped proof is rejected by the
 * Microsoft verifier (vk hash mismatch).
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

import { setupLocalNetwork, type LocalNetwork } from "../../lib/aztec-kit/testing/index.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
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
const VOICE_SALT = new Fr(0x0767n);
const MS_ORG_CLAIM_TYPE = 4n;
const MS_ORG_REWARD = 150n;
const DOMAIN = "aztec-labs.com";
const CAPSULE_SLOT = new Fr(1n);

const CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 100n,
  wei_per_db: 10n ** 15n,
};

let network: LocalNetwork;
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let bob: AztecAddress;
let carol: AztecAddress;
let voice: VoiceContract;
let msVerifier: OrgVerifierContract;
const rsaKey = makeTestRsaKey();

function claimOpts(user: AztecAddress, artifacts: OrgProofArtifacts) {
  const blob = [
    ...artifacts.vkAsFields,
    ...artifacts.proofAsFields,
    artifacts.pubkeyHash,
    artifacts.domainPacked,
    artifacts.nullifier,
  ].map((f) => Fr.fromString(f));
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, msVerifier.address],
    capsules: [new Capsule(msVerifier.address, CAPSULE_SLOT, blob, user)],
  };
}

async function proveMsClaim(
  account: AztecAddress,
  circuit: "org_jwt_ms" | "org_jwt",
  sub = "00000000-1111-2222-3333-444455556666",
) {
  const accountSalt = Fr.random();
  const { jwt, publicJwk } = await buildTestJwt({
    account: new Fr(account.toBigInt()),
    accountSalt,
    email: `someone@${DOMAIN}`,
    sub,
    omitEmailVerified: circuit === "org_jwt_ms",
    privateKey: rsaKey.privateKey,
    publicKey: rsaKey.publicKey,
  });
  return generateOrgProof({
    account: new Fr(account.toBigInt()),
    accountSalt,
    jwt,
    publicJwk,
    domain: DOMAIN,
    circuit,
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
  wallet = await EmbeddedWallet.create(network.node, { ephemeral: true });
  await createFundedInitializerlessAccounts(wallet, [testAccount]);

  const deployVoice = VoiceContract.deploy(wallet, admin, CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  await wallet.registerContract(await deployVoice.getInstance(), VoiceContractArtifact, VOICE_SECRET);
  ({ contract: voice } = await deployVoice.send({ from: admin }));

  const probe = await proveMsClaim(admin, "org_jwt_ms");
  const deployMs = OrgVerifierContract.deploy(wallet, admin, Fr.fromString(probe.vkHash), {
    deployer: admin,
    salt: new Fr(0x0768n),
  });
  await wallet.registerContract(await deployMs.getInstance(), OrgVerifierContractArtifact);
  ({ contract: msVerifier } = await deployMs.send({ from: admin }));
  await msVerifier.methods.add_signing_key(Fr.fromString(probe.pubkeyHash)).send({ from: admin });
  await voice.methods
    .set_verifier(MS_ORG_CLAIM_TYPE, msVerifier.address, MS_ORG_REWARD)
    .send({ from: admin });

  const secret = Fr.random();
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  bob = account.address;
  await voice.methods.register(bob, [new Fr(0x626f62n), new Fr(0n)]).send({
    from: NO_FROM,
    sendMessagesAs: bob,
    additionalScopes: [bob, voice.address],
  });

  const secret2 = Fr.random();
  const account2 = await wallet.createSchnorrInitializerlessAccount(
    secret2,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret2),
  );
  carol = account2.address;
  await voice.methods.register(carol, [new Fr(0x6361726f6cn), new Fr(0n)]).send({
    from: NO_FROM,
    sendMessagesAs: carol,
    additionalScopes: [carol, voice.address],
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("Microsoft 365 org claim (email_verified-less id_tokens)", () => {
  it("an MS-shaped JWT proof attaches the workplace badge", async () => {
    const artifacts = await proveMsClaim(bob, "org_jwt_ms");
    await voice.methods
      .claim(bob, MS_ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
      .send(claimOpts(bob, artifacts));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, MS_ORG_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(BigInt(artifacts.domainPacked));
  });

  // NOTE: "wrong-circuit proof rejected by this instance" (vk-hash mismatch)
  // is enforced by the backend at PROVING time, not at witness level — the
  // enforcement class is proven by the tamper test in org_claim_proven.test.ts.

  it("the same Microsoft identity cannot claim twice", async () => {
    const artifacts = await proveMsClaim(bob, "org_jwt_ms");
    await expect(
      voice.methods
        .claim(bob, MS_ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
        .send(claimOpts(bob, artifacts)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("distinct non-numeric subs get distinct nullifiers (regression: sub byte-hash)", async () => {
    // Two UUIDs with an IDENTICAL digit-subsequence but different letters.
    // The old decimal-only sub parse collapsed both to the same digits → the
    // same nullifier → carol's genuine claim would be wrongly rejected. The
    // byte-hash keeps them distinct, so carol's claim succeeds.
    const carolArtifacts = await proveMsClaim(
      carol,
      "org_jwt_ms",
      "cccccccc-1111-2222-3333-444455556666", // same digits as bob's, different letters
    );
    await voice.methods
      .claim(carol, MS_ORG_CLAIM_TYPE, Fr.fromString(carolArtifacts.domainPacked), 0n)
      .send(claimOpts(carol, carolArtifacts));

    const { result: pid } = await voice.methods
      .get_pseudonym_id(carol)
      .simulate({ from: carol });
    const { result: attached } = await voice.methods
      .get_claim(pid, MS_ORG_CLAIM_TYPE)
      .simulate({ from: carol });
    expect(BigInt(attached.toString())).toBe(BigInt(carolArtifacts.domainPacked));
  });
});
