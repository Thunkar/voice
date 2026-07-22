/**
 * Real-client-proof validation for the ETH-balance claim. This is the test the
 * whole EthStateVerifier chunked-recursion refactor exists for: the monolithic
 * `verify` circuit (~8 MB ACIR) crashed bb's client IVC in the browser
 * ("process_hn_recursion_constraints ... Actual: 2, Expected: 1"). The fake-proof
 * integration tests never caught it (proverEnabled defaults to the node's
 * realProofs, false on the in-process net), so here we force `proverEnabled:
 * true` and generate a REAL client proof with the same @aztec/bb.js@5.0.0 wasm
 * the browser uses — the claim only lands if the shrunken, chunked circuit folds.
 *
 * The balance is proven against a trustlessly anchored anvil block (VoiceAnchor
 * blockhash -> L1->L2 message -> header proof; no admin attestation). The anchor
 * is set up once in beforeAll so only the claim itself proves under bb.js.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EmbeddedWallet } from "@aztec/wallets/embedded";
import { getPXEConfig } from "@aztec/pxe/server";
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
  fetchAccountProof,
  fetchHeaderRlp,
  headerCapsuleFields,
  nodeCapsules,
  ACCOUNT_NODE_SEP,
} from "../../scripts/eth_state_proof.ts";
import { deployAndBindAnchor, anchorAndRelay, l1Rpc } from "./eth_anchor_helper.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1bef");
const VOICE_SALT = new Fr(0x0791n);
const BALANCE_CLAIM_TYPE = 7n;
const BALANCE_REWARD = 200n;
const CAPSULE_SLOT = new Fr(1n);
const HEADER_CAPSULE_SLOT = new Fr(4n);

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
let anchoredBlock: bigint;

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  return out;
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
  // The whole point: a REAL client prover (bb.js), not the in-process net's fake proofs.
  wallet = await EmbeddedWallet.create(network.node, {
    ephemeral: true,
    pxeConfig: { ...getPXEConfig(), proverEnabled: true },
  });
  await createFundedInitializerlessAccounts(wallet, [testAccount]);

  const deployVoice = VoiceContract.deploy(wallet, admin, CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  await wallet.registerContract(await deployVoice.getInstance(), VoiceContractArtifact, VOICE_SECRET);
  ({ contract: voice } = await deployVoice.send({ from: admin }));

  // ctor: (admin, ens_registry, sale_hook, sale_slot) — only balance is used here.
  const deployVerifier = EthStateVerifierContract.deploy(
    wallet,
    admin,
    new Fr(0),
    new Fr(0),
    new Fr(0),
    { deployer: admin, salt: new Fr(0x0792n) },
  );
  await wallet.registerContract(await deployVerifier.getInstance(), EthStateVerifierContractArtifact);
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  await voice.methods
    .set_verifier(BALANCE_CLAIM_TYPE, verifier.address, BALANCE_REWARD)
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

  // Trustless anchor set up once (its message-wait nudges prove under bb.js, so we
  // keep it out of the timed claim): bind VoiceAnchor, then anchor a settled block.
  const anchorAddress = await deployAndBindAnchor({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    verifier,
    admin,
  });
  const funder = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`).address;
  const rpc = l1Rpc(network.l1RpcUrl);
  await rpc("evm_mine", []);
  await rpc("evm_mine", []);
  const latest = BigInt((await rpc("eth_blockNumber", [])) as string);
  anchoredBlock = latest - 2n;
  const settled = await fetchAccountProof(network.l1RpcUrl, funder, { blockNumber: anchoredBlock });
  await anchorAndRelay({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    anchorAddress,
    blockNumber: settled.anchorBlockNumber,
    verifier,
    admin,
    nudge: () => voice.methods.set_config(CONFIG).send({ from: admin }),
  });
}, 900_000);

afterAll(async () => {
  await network?.stop();
});

describe("ETH balance claim — REAL client proof (chunked MPT recursion)", () => {
  it("generates a real bb.js proof for the balance claim and attaches the badge", async () => {
    const ethAccount = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`);
    const message = `Voice binds ${bob.toString()}`;
    const signature = await ethAccount.signMessage({ message });
    const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
    const proof = await fetchAccountProof(network.l1RpcUrl, ethAccount.address, {
      blockNumber: anchoredBlock,
    });
    expect(proof.balanceWei).toBeGreaterThan(100n * 10n ** 18n);
    const header = await fetchHeaderRlp(network.l1RpcUrl, proof.anchorBlockNumber);

    const blob = [
      ...hexToFields(publicKey.slice(4, 68)),
      ...hexToFields("0x" + publicKey.slice(68, 132)),
      ...hexToFields(signature.slice(0, 130)),
      ...proof.proofFields,
    ];
    const capsules = [
      new Capsule(verifier.address, CAPSULE_SLOT, blob, bob),
      new Capsule(verifier.address, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), bob),
      ...(await nodeCapsules(verifier.address, bob, ACCOUNT_NODE_SEP, proof.accountNodes)),
    ];

    // This send PROVES the claim tx client-side — the step that used to crash.
    await voice.methods.claim(bob, BALANCE_CLAIM_TYPE, new Fr(100n), 0n).send({
      from: NO_FROM,
      sendMessagesAs: bob,
      additionalScopes: [bob, voice.address, verifier.address],
      capsules,
    });

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, BALANCE_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(100n);
  }, 900_000);
});
