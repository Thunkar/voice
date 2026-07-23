/**
 * Claim-gated registration (review H3): with `register_grant = 0` — the real-
 * network config — the free faucet is closed and `register_with_claim` is the
 * only door in. Uses the MockVerifier (as the deploy script does on local) so
 * the focus is the gating + atomicity, not the inner proof.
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
import type { AztecAddress } from "@aztec/aztec.js/addresses";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  MockVerifierContract,
  MockVerifierContractArtifact,
} from "../../packages/contracts/artifacts/MockVerifier.ts";
import { stringToFields, NAME_FIELDS } from "../../packages/contracts/lib/encoding.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x9a7edn);
const CLAIM_TYPE = 1n;
const CLAIM_REWARD = 75n;

/** Real-network economics: no free signup grant. */
const GATED_CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 0n,
  wei_per_db: 10n ** 15n,
};

let network: LocalNetwork;
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let voice: VoiceContract;
let verifier: MockVerifierContract;

function sponsoredOpts(user: AztecAddress) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, verifier.address],
  };
}

async function freshUser(): Promise<AztecAddress> {
  const secret = Fr.random();
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  return account.address;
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
    constructorArgs: [admin, GATED_CONFIG],
    salt: VOICE_SALT,
    publicKeys,
    deployer: admin,
  });

  network = await setupLocalNetwork({ fundedAddresses: [admin, instance.address] });
  wallet = await EmbeddedWallet.create(network.node, { ephemeral: true });
  await createFundedInitializerlessAccounts(wallet, [testAccount]);

  const deployVoice = VoiceContract.deploy(wallet, admin, GATED_CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  await wallet.registerContract(await deployVoice.getInstance(), VoiceContractArtifact, VOICE_SECRET);
  ({ contract: voice } = await deployVoice.send({ from: admin }));

  const deployVerifier = MockVerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x9a7fn),
  });
  await wallet.registerContract(await deployVerifier.getInstance(), MockVerifierContractArtifact);
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  await voice.methods.set_verifier(CLAIM_TYPE, verifier.address, CLAIM_REWARD).send({ from: admin });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("Claim-gated registration (register_grant = 0)", () => {
  it("rejects the free-faucet register entirely", async () => {
    const mallory = await freshUser();
    await expect(
      voice.methods
        .register(mallory, stringToFields("mallory", NAME_FIELDS))
        .send(sponsoredOpts(mallory)),
    ).rejects.toThrow(/Registration requires a claim/i);
  });

  it("registers with a claim — reward is the signup grant, badge attaches", async () => {
    const alice = await freshUser();
    const secret = new Fr(0xa11cen);
    await voice.methods
      .register_with_claim(alice, stringToFields("alice", NAME_FIELDS), CLAIM_TYPE, 42n, secret)
      .send(sponsoredOpts(alice));

    expect(await balanceOf(alice)).toBe(CLAIM_REWARD); // no grant on top

    const { result: pid } = await voice.methods.get_pseudonym_id(alice).simulate({ from: alice });
    expect(BigInt(pid.toString())).not.toBe(0n);
    const { result: attached } = await voice.methods
      .get_claim(pid, CLAIM_TYPE)
      .simulate({ from: alice });
    expect(BigInt(attached.toString())).toBe(42n);

    // supply audit: exactly the reward was minted
    const { result: supply } = await voice.methods.get_supply().simulate({ from: alice });
    expect(BigInt(supply[0].toString())).toBe(CLAIM_REWARD);

    // and the reward is spendable — the whole point of claim-funded signup
    await voice.methods
      .post(alice, stringToFields("hello from a claim-gated network", 10), 0n, 1n, [0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n])
      .send({ from: NO_FROM, sendMessagesAs: alice, additionalScopes: [alice, voice.address] });
    expect(await balanceOf(alice)).toBe(CLAIM_REWARD - GATED_CONFIG.post_price);
  });

  it("one human, one pseudonym per claim type: the same identity cannot register twice", async () => {
    const sybil = await freshUser();
    await expect(
      voice.methods
        .register_with_claim(sybil, stringToFields("sybil", NAME_FIELDS), CLAIM_TYPE, 42n, new Fr(0xa11cen))
        .send(sponsoredOpts(sybil)),
    ).rejects.toThrow(/exists|[Nn]ullifier|dropped/);
  });

  it("a taken name is rejected before sponsorship — the claim survives for a retry", async () => {
    const bob = await freshUser();
    const secret = new Fr(0xb0bn);
    // "alice" is taken: the historical name-taken pre-check rejects this in the
    // private phase (before Voice pays), so no reserve is drained and no claim
    // nullifier is consumed. (A name taken between anchor and inclusion would
    // instead revert in the public init-once check — the rare retry race.)
    await expect(
      voice.methods
        .register_with_claim(bob, stringToFields("alice", NAME_FIELDS), CLAIM_TYPE, 7n, secret)
        .send(sponsoredOpts(bob)),
    ).rejects.toThrow(/Name already taken|exists/i);

    // same claim secret, fresh name: works, proving nothing was burned above
    await voice.methods
      .register_with_claim(bob, stringToFields("bob", NAME_FIELDS), CLAIM_TYPE, 7n, secret)
      .send(sponsoredOpts(bob));
    expect(await balanceOf(bob)).toBe(CLAIM_REWARD);
  });
});
