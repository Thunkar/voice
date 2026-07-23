/**
 * `reward_registry_anchor`: Voice's incentivized, permissionless relay of
 * zkPassport's Ethereum registry roots — the twin of `reward_anchor` for state
 * roots. A MockRootRegistry + RegistryAnchor stand in for zkPassport's L1
 * RootRegistry; a registered user calls the sponsored `reward_registry_anchor`,
 * which relays `anchor_registry_root` into the ZkPassportVerifier and pays the
 * relayer the anchor bounty. A repeat in the same epoch/slot collides on the
 * per-(pseudonym,epoch,slot) rate-limit nullifier and is dropped — no farming.
 *
 * No passport proof is involved: this exercises only the anchor-relay path
 * (which is what keeps the registry roots fresh without an admin).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EmbeddedWallet } from "@aztec/wallets/embedded";
import { Fr } from "@aztec/aztec.js/fields";
import { NO_FROM } from "@aztec/aztec.js/account";
import { EthAddress } from "@aztec/aztec.js/addresses";
import { getInitialTestAccountsData } from "@aztec/accounts/testing";
import { createFundedInitializerlessAccounts } from "@aztec/wallets/testing";
import { deriveMasterMessageSigningSecretKey } from "@aztec/stdlib/keys";
import { deriveKeys } from "@aztec/aztec.js/keys";
import { getContractInstanceFromInstantiationParams } from "@aztec/stdlib/contract";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import { LOCAL_L1_FUNDER_KEY } from "../../scripts/networks.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  ZkPassportVerifierContract,
  ZkPassportVerifierContractArtifact,
} from "../../packages/contracts/artifacts/ZkPassportVerifier.ts";
import { deployMockRootRegistry, deployRegistryAnchor, anchorRoots } from "../../scripts/anchor.ts";
import { l1Rpc } from "./eth_anchor_helper.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1bea");
const VOICE_SALT = new Fr(0x07a1n);
const ZKP_NATIONALITY_CLAIM_TYPE = 1n; // == Voice's ZKP_ANCHOR_CLAIM_TYPE
const ZKP_REWARD = 75n;
const ANCHOR_BOUNTY = 50n;
// Registry roots the mock publishes — small enough to be valid BN254 field elements.
const CERT_ROOT = ("0x00" + "11".repeat(31)) as `0x${string}`;
const CIRCUIT_ROOT = ("0x00" + "22".repeat(31)) as `0x${string}`;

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
let carol: AztecAddress;
let voice: VoiceContract;
let verifier: ZkPassportVerifierContract;
let registryAnchor: `0x${string}`;

/** Nudge L1 time + an L2 block until the anchor message is consumable. */
async function waitForMessage(messageHash: Fr) {
  const rpc = l1Rpc(network.l1RpcUrl);
  for (let i = 0; i < 90; i++) {
    if (await isL1ToL2MessageReady(network.node, messageHash)) return;
    await rpc("evm_increaseTime", [36]);
    await rpc("evm_mine", []);
    await voice.methods.set_config(CONFIG).send({ from: admin });
  }
  throw new Error("registry-anchor message never became available");
}

async function postRoots() {
  const anchored = await anchorRoots({
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    anchorAddress: registryAnchor,
  });
  await waitForMessage(anchored.messageHash);
  return anchored;
}

const rewardOpts = () => ({
  from: NO_FROM as typeof NO_FROM,
  sendMessagesAs: carol,
  additionalScopes: [carol, voice.address, verifier.address],
});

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

  // ZkPassportVerifier ctor (vk_hash, scope, subscope, admin) — the proof-verifying
  // fields are arbitrary here; we only exercise the anchor-relay path.
  const deployVerifier = ZkPassportVerifierContract.deploy(
    wallet,
    new Fr(1),
    new Fr(2),
    new Fr(3),
    new Fr(0), // accepted_nullifier_type: NON_SALTED (unused by the anchor-reward path)
    admin,
    { deployer: admin, salt: new Fr(0x07a2n) },
  );
  await wallet.registerContract(
    await deployVerifier.getInstance(),
    ZkPassportVerifierContractArtifact,
  );
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  // reward_registry_anchor resolves the verifier from the nationality claim type.
  await voice.methods
    .set_verifier(ZKP_NATIONALITY_CLAIM_TYPE, verifier.address, ZKP_REWARD)
    .send({ from: admin });

  // Mock RootRegistry (seeded) + RegistryAnchor pointed AT the verifier; bind it.
  const rootRegistry = await deployMockRootRegistry({
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    certRoot: CERT_ROOT,
    circuitRoot: CIRCUIT_ROOT,
  });
  registryAnchor = await deployRegistryAnchor({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    rootRegistry,
    l2Verifier: verifier.address,
  });
  await verifier.methods.set_portal(EthAddress.fromString(registryAnchor)).send({ from: admin });

  const secret = Fr.random();
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  carol = account.address;
  await voice.methods.register(carol, [new Fr(0x6361726f6cn), new Fr(0n)]).send({
    from: NO_FROM,
    sendMessagesAs: carol,
    additionalScopes: [carol, voice.address],
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("reward_registry_anchor: sponsored, permissionless registry-root relay", () => {
  it("relays the roots, pays the bounty, and records them on the verifier", async () => {
    const balOf = async () =>
      BigInt((await voice.methods.get_balance(carol).simulate({ from: carol })).result.toString());

    // Post two anchor messages UP FRONT (same roots, distinct leaves), so the two
    // relays below run back-to-back with no time warp between them — postRoots'
    // finalization loop advances L1/L2 time by a variable amount, and if that ran
    // BETWEEN the relays it could cross a rate-limit epoch boundary and defeat the
    // slot-0 collision this test asserts.
    const a1 = await postRoots();
    const a2 = await postRoots();

    const before = await balOf();
    await voice.methods
      .reward_registry_anchor(carol, 0, a1.certRoot, a1.circuitRoot, new Fr(a1.messageIndex))
      .send(rewardOpts());
    // The relayer earned the anchor bounty…
    expect(await balOf()).toBe(before + ANCHOR_BOUNTY);
    // …and the enqueued anchor_registry_root recorded both roots (reverts if not).
    await verifier.methods.has_cert_root(a1.certRoot).simulate({ from: carol });
    await verifier.methods.has_circuit_root(a1.circuitRoot).simulate({ from: carol });

    // Reusing slot 0 in the same epoch collides on the per-(pseudonym,epoch,slot)
    // rate-limit nullifier — dropped before the relay, so it can't be farmed.
    await expect(
      voice.methods
        .reward_registry_anchor(carol, 0, a2.certRoot, a2.circuitRoot, new Fr(a2.messageIndex))
        .send(rewardOpts()),
    ).rejects.toThrow(/nullifier|duplicate|already|exist/i);
  }, 300_000);
});
