/**
 * End-to-end org claim (StealthNote-style): a user proves they hold a
 * Google-signed JWT for a verified @aztec-labs.com address, bound to their
 * Aztec account — and Voice attaches the "org" badge + mints the reward.
 *
 * The whole pipeline runs for real: RSA-2048 JWT signed by a test key →
 * noir-jwt witness → UltraHonk proof (bb.js) → proof travels in a capsule →
 * OrgVerifier runs `std::verify_proof_with_type` in a private function →
 * Voice nullifies (claim_type, sub-nullifier) and credits dB.
 *
 * NOTE: with `proverEnabled: false` (default here) the recursion constraint is
 * only exercised at witness level — see the realProofs variant at the bottom.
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
const VOICE_SALT = new Fr(0x0761n);
const ORG_CLAIM_TYPE = 3n;
const ORG_REWARD = 150n;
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
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let bob: AztecAddress;
let carol: AztecAddress;
let voice: VoiceContract;
let orgVerifier: OrgVerifierContract;
// One "Google" signing key shared by the suite (registered with the verifier).
const rsaKey = makeTestRsaKey();

function sponsoredOpts(user: AztecAddress, artifacts?: OrgProofArtifacts) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, orgVerifier.address],
    ...(artifacts
      ? {
          capsules: [
            new Capsule(
              orgVerifier.address,
              PROOF_CAPSULE_SLOT,
              [
                ...artifacts.vkAsFields,
                ...artifacts.proofAsFields,
                artifacts.pubkeyHash,
                artifacts.domainPacked,
                artifacts.nullifier,
              ].map((f) => Fr.fromString(f)),
              user,
            ),
          ],
        }
      : {}),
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

async function balanceOf(user: AztecAddress): Promise<bigint> {
  const { result } = await voice.methods.get_balance(user).simulate({ from: user });
  return BigInt(result.toString());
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

  // Deploy the org verifier pinned to the circuit's vk hash, then attest the
  // test "Google" key and plug the verifier into Voice.
  const probe = await proveOrgClaim(admin, "999"); // cheap way to learn vkHash+pubkeyHash for this key
  const deployOrg = OrgVerifierContract.deploy(wallet, admin, Fr.fromString(probe.vkHash), {
    deployer: admin,
    salt: new Fr(0x0762n),
  });
  await wallet.registerContract(await deployOrg.getInstance(), OrgVerifierContractArtifact);
  ({ contract: orgVerifier } = await deployOrg.send({ from: admin }));
  await orgVerifier.methods.add_signing_key(Fr.fromString(probe.pubkeyHash)).send({ from: admin });
  await voice.methods
    .set_verifier(ORG_CLAIM_TYPE, orgVerifier.address, ORG_REWARD)
    .send({ from: admin });

  // Two unfunded users.
  for (const who of ["bob", "carol"] as const) {
    const secret = Fr.random();
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.random(),
      deriveMasterMessageSigningSecretKey(secret),
    );
    if (who === "bob") bob = account.address;
    else carol = account.address;
  }
  await voice.methods
    .register(bob, [new Fr(0x626f62n), new Fr(0n)])
    .send(sponsoredOpts(bob));
  await voice.methods
    .register(carol, [new Fr(0x6361726f6cn), new Fr(0n)])
    .send(sponsoredOpts(carol));
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("Org claim via in-contract JWT proof verification", () => {
  const BOB_SUB = "112233445566778899000";

  it("bob claims his workplace — badge attaches, 150 dB land", async () => {
    const artifacts = await proveOrgClaim(bob, BOB_SUB);
    const before = await balanceOf(bob);

    await voice.methods
      .claim(bob, ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
      .send(sponsoredOpts(bob, artifacts));

    expect(await balanceOf(bob)).toBe(before + ORG_REWARD);

    const { result: pseudonymId } = await voice.methods
      .get_pseudonym_id(bob)
      .simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pseudonymId, ORG_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(BigInt(artifacts.domainPacked));
    // The packed claim value decodes back to the domain string.
    expect(
      Buffer.from(BigInt(artifacts.domainPacked).toString(16), "hex").toString(),
    ).toBe(DOMAIN);
  }, 600_000);

  it("the same Google identity cannot fund a second pseudonym", async () => {
    // carol presents a fresh, valid proof — bound to HER account, but for the
    // same Google `sub`. The (claim_type, nullifier) pair is already spent.
    const artifacts = await proveOrgClaim(carol, BOB_SUB);

    await expect(
      voice.methods
        .claim(carol, ORG_CLAIM_TYPE, Fr.fromString(artifacts.domainPacked), 0n)
        .send(sponsoredOpts(carol, artifacts)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  }, 600_000);

  it("rejects a claim whose value does not match the proven domain", async () => {
    const artifacts = await proveOrgClaim(carol, "55555555555555555555");
    await expect(
      voice.methods
        .claim(carol, ORG_CLAIM_TYPE, new Fr(0xbadn), 0n)
        .send(sponsoredOpts(carol, artifacts)),
    ).rejects.toThrow(/Claim value does not match/i);
  }, 600_000);
});
