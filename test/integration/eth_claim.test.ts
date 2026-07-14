/**
 * Ethereum address-ownership claim: the user signs
 * "Voice binds 0x<aztec account>" with their Ethereum key (personal_sign) and
 * the EthVerifier checks the secp256k1 signature + address derivation
 * in-circuit. Self-sovereign — no third party, no inner proof.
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
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashMessage, recoverPublicKey } from "viem";

import { setupLocalNetwork, type LocalNetwork } from "../../lib/aztec-kit/testing/index.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  EthVerifierContract,
  EthVerifierContractArtifact,
} from "../../packages/contracts/artifacts/EthVerifier.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x0765n);
const ETH_CLAIM_TYPE = 6n;
const ETH_REWARD = 100n;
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
let ethVerifier: EthVerifierContract;

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  }
  return out;
}

/** Sign the binding message for `user` and build the verifier capsule. */
async function ethSignatureCapsule(user: AztecAddress, ethPrivateKey: `0x${string}`) {
  const account = privateKeyToAccount(ethPrivateKey);
  const message = `Voice binds ${user.toString()}`;
  const signature = await account.signMessage({ message });
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
  // publicKey = 0x04 ‖ x(32) ‖ y(32); signature = r(32) ‖ s(32) ‖ v(1)
  const blob = [
    ...hexToFields(publicKey.slice(4, 68)), // x
    ...hexToFields("0x" + publicKey.slice(68, 132)), // y
    ...hexToFields(signature.slice(0, 130)), // r ‖ s (drop v)
  ];
  return {
    capsule: new Capsule(ethVerifier.address, CAPSULE_SLOT, blob, user),
    addressField: new Fr(BigInt(account.address)),
  };
}

function claimOpts(user: AztecAddress, capsule: Capsule) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, ethVerifier.address],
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

  const deployEth = EthVerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x0766n),
  });
  await wallet.registerContract(await deployEth.getInstance(), EthVerifierContractArtifact);
  ({ contract: ethVerifier } = await deployEth.send({ from: admin }));
  await voice.methods
    .set_verifier(ETH_CLAIM_TYPE, ethVerifier.address, ETH_REWARD)
    .send({ from: admin });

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

describe("Ethereum address-ownership claim", () => {
  const BOB_ETH_KEY = generatePrivateKey();

  it("a personal_sign signature attaches the address badge and mints the reward", async () => {
    const { capsule, addressField } = await ethSignatureCapsule(bob, BOB_ETH_KEY);
    const before = await balanceOf(bob);

    await voice.methods
      .claim(bob, ETH_CLAIM_TYPE, addressField, 0n)
      .send(claimOpts(bob, capsule));

    expect(await balanceOf(bob)).toBe(before + ETH_REWARD);

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, ETH_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(addressField.toBigInt());
  });

  it("the same Ethereum address cannot back a second pseudonym", async () => {
    // carol signs correctly with HER account binding — but with bob's key.
    const { capsule, addressField } = await ethSignatureCapsule(carol, BOB_ETH_KEY);
    await expect(
      voice.methods.claim(carol, ETH_CLAIM_TYPE, addressField, 0n).send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("a signature bound to someone else's account is rejected", async () => {
    // capsule built for bob's binding message, replayed by carol
    const key = generatePrivateKey();
    const { capsule, addressField } = await ethSignatureCapsule(bob, key);
    await expect(
      voice.methods.claim(carol, ETH_CLAIM_TYPE, addressField, 0n).send({
        ...claimOpts(carol, new Capsule(ethVerifier.address, CAPSULE_SLOT, capsule.data, carol)),
      }),
    ).rejects.toThrow(/Invalid signature/i);
  });

  it("claiming an address you didn't sign for is rejected", async () => {
    const key = generatePrivateKey();
    const { capsule } = await ethSignatureCapsule(carol, key);
    await expect(
      voice.methods
        .claim(carol, ETH_CLAIM_TYPE, new Fr(0xdeadbeefn), 0n)
        .send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/Claim value does not match signer address/i);
  });
});
