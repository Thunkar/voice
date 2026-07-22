/**
 * Aztec token-sale participant claim: the exact same MPT storage proof as the
 * ERC-20 balance claim (account proof of a contract -> its storage root; storage
 * proof that `mapping(address=>uint)[signer] > 0`), but the contract + slot are
 * PINNED as immutable ctor args to the sale's AztecAuctionHook `totalPurchased`
 * mapping — so participation can't be forged against a different contract. The
 * mock hook's storage is planted on anvil; verified against a trustlessly
 * anchored root (VoiceAnchor blockhash -> L1->L2 message -> header proof; no
 * admin attestation). On the live testnet this instead proves against the real
 * Sepolia hook (`0x00909344…`, slot 3) via the same trustless anchor.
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
import { privateKeyToAccount } from "viem/accounts";
import { hashMessage, recoverPublicKey } from "viem";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import { LOCAL_L1_FUNDER_KEY } from "../../scripts/networks.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  EthStateVerifierContract,
  EthStateVerifierContractArtifact,
} from "../../packages/contracts/artifacts/EthStateVerifier.ts";
import {
  fetchTokenBalanceProof,
  buildTokenProof,
  fetchHeaderRlp,
  headerCapsuleFields,
  nodeCapsules,
  ACCOUNT_NODE_SEP,
  STORAGE_NODE_SEP,
} from "../../scripts/eth_state_proof.ts";
import { deployAndBindAnchor, anchorAndRelay, l1Rpc } from "./eth_anchor_helper.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be5");
const VOICE_SALT = new Fr(0x0778n);
const SALE_CLAIM_TYPE = 19n;
const SALE_REWARD = 120n;
const TOKEN_ACCOUNT_SLOT = new Fr(1n);
const TOKEN_STORAGE_SLOT = new Fr(5n);
const HEADER_CAPSULE_SLOT = new Fr(4n);
const DUMMY_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as const;
// The real Sepolia AuctionHook (its `totalPurchased` mapping is at slot 3).
const SALE_HOOK = "0x009093443BbEcC0b981De69fAC5947e91713C9Ed" as const;
const WRONG_HOOK = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
const SALE_SLOT = 3n;
const PARTICIPATED_MARKER = new Fr(1n);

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
let voice: VoiceContract;
let verifier: EthStateVerifierContract;
let anchorAddress: `0x${string}`;

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  return out;
}

/** Plant `totalPurchased[funder] = amount` on a mock hook at `slot`, anchor the
 * block its proof roots at, and build the account + storage + header capsules,
 * signed to bind `user`. Each test plants its own state, so each anchors. */
async function buildSaleCapsule(
  user: AztecAddress,
  hook: `0x${string}`,
  slot: bigint,
  amount: bigint,
) {
  const ethAccount = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`);
  const message = `Voice binds ${user.toString()}`;
  const signature = await ethAccount.signMessage({ message });
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });

  // Plant (setStorageAt + mine), settle a couple blocks back, re-prove there.
  await fetchTokenBalanceProof(network.l1RpcUrl, hook, ethAccount.address, slot, amount, 1n);
  const rpc = l1Rpc(network.l1RpcUrl);
  await rpc("evm_mine", []);
  await rpc("evm_mine", []);
  const latest = BigInt((await rpc("eth_blockNumber", [])) as string);
  const tok = await buildTokenProof(
    network.l1RpcUrl,
    hook,
    ethAccount.address,
    slot,
    1n, // threshold — the sale circuit only requires > 0
    { blockNumber: latest - 2n },
  );
  await anchorAndRelay({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    anchorAddress,
    blockNumber: tok.anchorBlockNumber,
    verifier,
    admin,
    nudge: () => voice.methods.set_config(CONFIG).send({ from: admin }),
  });
  const header = await fetchHeaderRlp(network.l1RpcUrl, tok.anchorBlockNumber);
  const accountBlob = [
    ...hexToFields(publicKey.slice(4, 68)),
    ...hexToFields("0x" + publicKey.slice(68, 132)),
    ...hexToFields(signature.slice(0, 130)),
    ...tok.accountFields,
  ];
  return {
    tok,
    capsules: [
      new Capsule(verifier.address, TOKEN_ACCOUNT_SLOT, accountBlob, user),
      new Capsule(verifier.address, TOKEN_STORAGE_SLOT, tok.storageFields, user),
      new Capsule(verifier.address, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), user),
      ...(await nodeCapsules(verifier.address, user, ACCOUNT_NODE_SEP, tok.accountNodes)),
      ...(await nodeCapsules(verifier.address, user, STORAGE_NODE_SEP, tok.storageNodes)),
    ],
  };
}

function claimOpts(user: AztecAddress, capsules: Capsule[]) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, verifier.address],
    capsules,
  };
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

  // ctor: (admin, ens_registry, sale_hook, sale_slot) — the sale hook + slot are
  // now pinned at construction (init-once used to be an admin set_sale_config).
  const deployVerifier = EthStateVerifierContract.deploy(
    wallet,
    admin,
    new Fr(BigInt(DUMMY_REGISTRY)),
    new Fr(BigInt(SALE_HOOK)),
    new Fr(SALE_SLOT),
    { deployer: admin, salt: new Fr(0x0779n) },
  );
  await wallet.registerContract(await deployVerifier.getInstance(), EthStateVerifierContractArtifact);
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  await voice.methods.set_verifier(SALE_CLAIM_TYPE, verifier.address, SALE_REWARD).send({ from: admin });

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

  anchorAddress = await deployAndBindAnchor({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    verifier,
    admin,
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("Aztec token-sale participant claim (pinned AuctionHook storage proof)", () => {
  it("attaches the participant badge for a nonzero totalPurchased", async () => {
    const before = BigInt(
      (await voice.methods.get_balance(bob).simulate({ from: bob })).result.toString(),
    );
    const { capsules } = await buildSaleCapsule(bob, SALE_HOOK, SALE_SLOT, 18_360_914_105_594_955n);

    await voice.methods
      .claim(bob, SALE_CLAIM_TYPE, PARTICIPATED_MARKER, 0n)
      .send(claimOpts(bob, capsules));

    expect(
      BigInt((await voice.methods.get_balance(bob).simulate({ from: bob })).result.toString()),
    ).toBe(before + SALE_REWARD);
    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, SALE_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(PARTICIPATED_MARKER.toBigInt());
  }, 300_000);

  it("rejects a proof against a different contract than the pinned hook", async () => {
    // Valid storage proof, but of WRONG_HOOK — the circuit pins the sale hook.
    const { capsules } = await buildSaleCapsule(bob, WRONG_HOOK, SALE_SLOT, 1_000_000_000n);
    await expect(
      voice.methods
        .claim(bob, SALE_CLAIM_TYPE, PARTICIPATED_MARKER, 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Not the sale hook contract/i);
  }, 300_000);

  it("rejects a proof of the wrong storage slot", async () => {
    // Correct hook, but the mapping proven at slot 4 instead of the pinned 3.
    const { capsules } = await buildSaleCapsule(bob, SALE_HOOK, SALE_SLOT + 1n, 1_000_000_000n);
    await expect(
      voice.methods
        .claim(bob, SALE_CLAIM_TYPE, PARTICIPATED_MARKER, 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Wrong sale storage slot/i);
  }, 300_000);
});
