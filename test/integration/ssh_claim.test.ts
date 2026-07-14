/**
 * SSH-key ownership claim: the user ECDSA-signs "Voice binds 0x<aztec account>"
 * with their `ecdsa-sha2-nistp256` SSH key and the SshVerifier checks the P-256
 * signature + recomputes the SSH key fingerprint in-circuit. Self-sovereign —
 * no third party, no inner proof. `unique_id = fingerprint`, so one SSH key
 * backs one pseudonym; the GitHub linkage (github.com/<user>.keys) is public
 * and auditable, not proven here.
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
  SshVerifierContract,
  SshVerifierContractArtifact,
} from "../../packages/contracts/artifacts/SshVerifier.ts";
import { makeSshKey, buildSshBlob, sshFingerprintField, type SshKey } from "../../scripts/ssh_proof.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be4");
const VOICE_SALT = new Fr(0x0774n);
const SSH_CLAIM_TYPE = 15n;
const SSH_REWARD = 80n;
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
let sshVerifier: SshVerifierContract;

/** Sign the binding message for `user` with `key` and build the capsule. */
function sshCapsule(user: AztecAddress, key: SshKey) {
  const blob = buildSshBlob(key, user.toString());
  return {
    capsule: new Capsule(sshVerifier.address, CAPSULE_SLOT, blob, user),
    fingerprint: sshFingerprintField(key.publicKey),
  };
}

function claimOpts(user: AztecAddress, capsule: Capsule) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, sshVerifier.address],
    capsules: [capsule],
  };
}

function sponsoredOpts(user: AztecAddress) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address],
  };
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

  const deploySsh = SshVerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x0775n),
  });
  await wallet.registerContract(await deploySsh.getInstance(), SshVerifierContractArtifact);
  ({ contract: sshVerifier } = await deploySsh.send({ from: admin }));
  await voice.methods.set_verifier(SSH_CLAIM_TYPE, sshVerifier.address, SSH_REWARD).send({ from: admin });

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
  await voice.methods.register(bob, [new Fr(0x626f62n), new Fr(0n)]).send(sponsoredOpts(bob));
  await voice.methods
    .register(carol, [new Fr(0x6361726f6cn), new Fr(0n)])
    .send(sponsoredOpts(carol));
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("SSH-key ownership claim (ecdsa-sha2-nistp256, in-circuit fingerprint)", () => {
  const bobKey = makeSshKey();

  it("a P-256 SSH signature attaches the fingerprint badge and mints the reward", async () => {
    const { capsule, fingerprint } = sshCapsule(bob, bobKey);
    const before = await balanceOf(bob);

    await voice.methods.claim(bob, SSH_CLAIM_TYPE, fingerprint, 0n).send(claimOpts(bob, capsule));

    expect(await balanceOf(bob)).toBe(before + SSH_REWARD);
    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, SSH_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(fingerprint.toBigInt());
  });

  it("the same SSH key cannot back a second pseudonym", async () => {
    // carol signs HER binding, but with bob's key → same fingerprint nullifier.
    const { capsule, fingerprint } = sshCapsule(carol, bobKey);
    await expect(
      voice.methods.claim(carol, SSH_CLAIM_TYPE, fingerprint, 0n).send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("a signature bound to someone else's account is rejected", async () => {
    // capsule built for bob's binding message, replayed by carol.
    const key = makeSshKey();
    const { capsule, fingerprint } = sshCapsule(bob, key);
    await expect(
      voice.methods.claim(carol, SSH_CLAIM_TYPE, fingerprint, 0n).send({
        ...claimOpts(carol, new Capsule(sshVerifier.address, CAPSULE_SLOT, capsule.data, carol)),
      }),
    ).rejects.toThrow(/Invalid signature/i);
  });

  it("claiming a fingerprint you didn't prove is rejected", async () => {
    const key = makeSshKey();
    const { capsule } = sshCapsule(carol, key);
    await expect(
      voice.methods
        .claim(carol, SSH_CLAIM_TYPE, new Fr(0xdeadbeefn), 0n)
        .send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/Claim value is not the proven key fingerprint/i);
  });
});
