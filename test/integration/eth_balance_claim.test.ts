/**
 * ETH balance claim via a real Merkle-Patricia account proof, verified inside
 * a private function (keccakf1600-backed MPT walk) against an admin-attested
 * L1 state root. The proof comes from the local anvil via eth_getProof;
 * ownership of the proven address is bound with the same personal_sign scheme
 * as the address claim.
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
import { EthAddress } from "@aztec/aztec.js/addresses";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
import { anchorBlock, deployVoiceAnchor } from "../../scripts/anchor.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x076bn);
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

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  }
  return out;
}

async function buildCapsule(user: AztecAddress, thresholdOverride?: bigint) {
  const ethAccount = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`);
  const message = `Voice binds ${user.toString()}`;
  const signature = await ethAccount.signMessage({ message });
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });

  const proof = await fetchAccountProof(network.l1RpcUrl, ethAccount.address);
  const blob = [
    ...hexToFields(publicKey.slice(4, 68)),
    ...hexToFields("0x" + publicKey.slice(68, 132)),
    ...hexToFields(signature.slice(0, 130)),
    ...proof.proofFields,
  ];
  void thresholdOverride;
  const capsules = [
    new Capsule(verifier.address, CAPSULE_SLOT, blob, user),
    ...(await nodeCapsules(verifier.address, user, ACCOUNT_NODE_SEP, proof.accountNodes)),
  ];
  return { proof, capsules };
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

  // ens_registry arg is irrelevant for balance claims; any value works.
  const deployVerifier = EthStateVerifierContract.deploy(wallet, admin, new Fr(0), {
    deployer: admin,
    salt: new Fr(0x076cn),
  });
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
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("ETH balance claim (MPT account proof in a private circuit)", () => {
  it("proves >= 100 ETH against an attested state root", async () => {
    const { proof, capsules } = await buildCapsule(bob);
    expect(proof.balanceWei).toBeGreaterThan(100n * 10n ** 18n);

    await verifier.methods
      .attest_state_root(proof.stateRoot)
      .send({ from: admin });

    await voice.methods
      .claim(bob, BALANCE_CLAIM_TYPE, new Fr(100n), 0n)
      .send(claimOpts(bob, capsules));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, BALANCE_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(100n);
  });

  it("rejects a threshold above the real balance", async () => {
    const { proof, capsules } = await buildCapsule(bob);
    // the chain moved since the first claim — attest the fresh root so the
    // failure is the balance check, not the root check
    await verifier.methods
      .attest_state_root(proof.stateRoot)
      .send({ from: admin });
    // anvil funder has ~10k ETH; a million is a lie
    await expect(
      voice.methods
        .claim(bob, BALANCE_CLAIM_TYPE, new Fr(1_000_000n), 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Balance below claimed threshold/i);
  });

  // Live Sepolia proof — opt-in via SEPOLIA_TEST_KEY (a funded throwaway key,
  // NEVER committed). Skipped when unset, so no secret lives in the repo.
  const SEPOLIA_KEY = process.env.SEPOLIA_TEST_KEY as `0x${string}` | undefined;
  it.skipIf(!SEPOLIA_KEY)("proves >= 1 ETH for a REAL Sepolia account (live eth_getProof)", async () => {
    const SEPOLIA_ADDRESS = privateKeyToAccount(SEPOLIA_KEY!).address;
    const RPCS = [
      "https://ethereum-sepolia-rpc.publicnode.com",
      "https://sepolia.drpc.org",
      "https://1rpc.io/sepolia",
    ];

    // The admin-attested-root anchor is exactly what makes this testable: the
    // local Aztec chain has no relation to Sepolia, we just attest its root.
    let proof;
    let lastErr: unknown;
    for (const rpc of RPCS) {
      try {
        proof = await fetchAccountProof(rpc, SEPOLIA_ADDRESS as `0x${string}`);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!proof) throw new Error(`All Sepolia RPCs failed: ${String(lastErr)}`);
    expect(proof.balanceWei).toBeGreaterThan(10n ** 18n);

    await verifier.methods
      .attest_state_root(proof.stateRoot)
      .send({ from: admin });

    const account = privateKeyToAccount(SEPOLIA_KEY!);
    expect(SEPOLIA_ADDRESS).toMatch(/^0x/);
    const message = `Voice binds ${bob.toString()}`;
    const signature = await account.signMessage({ message });
    const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
    const blob = [
      ...hexToFields(publicKey.slice(4, 68)),
      ...hexToFields("0x" + publicKey.slice(68, 132)),
      ...hexToFields(signature.slice(0, 130)),
      ...proof.proofFields,
    ];
    const capsules = [
      new Capsule(verifier.address, CAPSULE_SLOT, blob, bob),
      ...(await nodeCapsules(verifier.address, bob, ACCOUNT_NODE_SEP, proof.accountNodes)),
    ];

    await voice.methods
      .claim(bob, BALANCE_CLAIM_TYPE, new Fr(1n), 0n)
      .send(claimOpts(bob, capsules));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, BALANCE_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(1n);
  }, 300_000);

  it("rejects proofs against unattested state roots", async () => {
    const { proof, capsules } = await buildCapsule(bob);
    // mine an L1 block so the fresh proof's root differs from the attested one
    void proof;
    const tampered = capsules[0].data.slice();
    tampered[128] = new Fr(tampered[128].toBigInt() ^ 1n); // flip a root limb
    // Root check runs before the MPT walk, so the tampered root fails first;
    // node capsules are still supplied so this is the ONLY difference.
    await expect(
      voice.methods
        .claim(bob, BALANCE_CLAIM_TYPE, new Fr(100n), 0n)
        .send(
          claimOpts(bob, [
            new Capsule(verifier.address, CAPSULE_SLOT, tampered, bob),
            ...capsules.slice(1),
          ]),
        ),
    ).rejects.toThrow(/uninitialized PublicImmutable|root/i);
  });
});

// ── Trustless anchor: VoiceAnchor on L1 → L1->L2 message → header proof ────

describe("Trustless anchored root", () => {
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(network.l1RpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  };

  /** Nudge L1 time + L2 blocks until the anchor message is consumable. */
  async function waitForAnchorMessage(messageHash: Fr) {
    for (let i = 0; i < 90; i++) {
      if (await isL1ToL2MessageReady(network.node, messageHash)) return;
      await rpc("evm_increaseTime", [36]);
      await rpc("evm_mine", []);
      // any L2 tx makes the automine sequencer produce a block that pulls in
      // newly finalized L1 messages; a throwaway attestation (fresh random
      // key each round, so init-once never collides) is the cheapest
      const junkRoot = Array.from({ length: 4 }, () => Fr.random().toBigInt() % 2n ** 64n);
      await verifier.methods.attest_state_root(junkRoot).send({ from: admin });
    }
    throw new Error("anchor message never became available");
  }

  let anchorAddress: `0x${string}`;
  let ethKey: `0x${string}`;
  let ethAddr: `0x${string}`;
  let carol: AztecAddress;

  async function anchoredClaimParts(user: AztecAddress, proofBlock: bigint) {
    const ethAccount = privateKeyToAccount(ethKey);
    const message = `Voice binds ${user.toString()}`;
    const signature = await ethAccount.signMessage({ message });
    const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
    const proof = await fetchAccountProof(network.l1RpcUrl, ethAddr, {
      anchored: true,
      blockNumber: proofBlock,
    });
    // Anchor (and prove against) the block whose stateRoot the proof actually
    // roots at — `proofBlock` on a spec-compliant node, `proofBlock + 1` on anvil
    // (see fetchAccountProof). Taking the header of that block keeps the
    // in-circuit header stateRoot, the hints state root, and the proof nodes all
    // consistent on every backend.
    const header = await fetchHeaderRlp(network.l1RpcUrl, proof.anchorBlockNumber);
    const blob = [
      ...hexToFields(publicKey.slice(4, 68)),
      ...hexToFields("0x" + publicKey.slice(68, 132)),
      ...hexToFields(signature.slice(0, 130)),
      ...proof.proofFields,
    ];
    return {
      proof,
      header,
      anchorBlockNumber: proof.anchorBlockNumber,
      capsules: [
        new Capsule(verifier.address, CAPSULE_SLOT, blob, user),
        new Capsule(verifier.address, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), user),
        ...(await nodeCapsules(verifier.address, user, ACCOUNT_NODE_SEP, proof.accountNodes)),
      ],
    };
  }

  it("anchors a blockhash via the L1 contract and proves a balance from the header — no trusted party", async () => {
    // A fresh ETH identity whose balance exists in the anchored block's state.
    ethKey = generatePrivateKey();
    ethAddr = privateKeyToAccount(ethKey).address;
    await rpc("anvil_setBalance", [ethAddr, "0x" + (150n * 10n ** 18n).toString(16)]);
    await rpc("evm_mine", []);
    await rpc("evm_mine", []);

    // Deploy the permissionless anchor on the test anvil; admin binds it once.
    anchorAddress = await deployVoiceAnchor({
      node: network.node,
      l1RpcUrl: network.l1RpcUrl,
      l1ChainId: network.l1ChainId,
      l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
      l2Verifier: verifier.address,
    });
    await verifier.methods.set_portal(EthAddress.fromString(anchorAddress)).send({ from: admin });

    // A fresh unfunded user claims against the anchored header.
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

    // Build the claim against a settled block. The account proof determines WHICH
    // block must be anchored — the one whose stateRoot it roots at (proofBlock on
    // a spec-compliant node, proofBlock+1 on anvil) — so fetch it first, then
    // anchor exactly that block. `latest - 2` leaves headroom for the +1 offset.
    const latest = BigInt((await rpc("eth_blockNumber", [])) as string);
    const { header, capsules, anchorBlockNumber } = await anchoredClaimParts(carol, latest - 2n);

    // blockhash(n) needs n < current; anchorBlockNumber ≤ latest-1 < current.
    const anchored = await anchorBlock({
      l1RpcUrl: network.l1RpcUrl,
      l1ChainId: network.l1ChainId,
      l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
      anchorAddress,
      blockNumber: anchorBlockNumber,
    });
    expect(header.blockHash).toBe(anchored.blockHash);

    await waitForAnchorMessage(anchored.messageHash);

    // Permissionless relay: consume the message into the anchored map.
    await verifier.methods
      .anchor_root(new Fr(anchored.blockNumber), anchored.hashHi, anchored.hashLo, new Fr(anchored.messageIndex))
      .send({ from: admin });
    const { result: anchoredNumber } = await verifier.methods
      .get_anchored_block(anchored.hashHi, anchored.hashLo)
      .simulate({ from: admin });
    expect(BigInt(anchoredNumber.toString())).toBe(anchorBlockNumber);

    await voice.methods.claim(carol, BALANCE_CLAIM_TYPE, new Fr(100n), 0n).send({
      from: NO_FROM,
      sendMessagesAs: carol,
      additionalScopes: [carol, voice.address, verifier.address],
      capsules,
    });

    const { result: pid } = await voice.methods.get_pseudonym_id(carol).simulate({ from: carol });
    const { result: attached } = await voice.methods
      .get_claim(pid, BALANCE_CLAIM_TYPE)
      .simulate({ from: carol });
    expect(BigInt(attached.toString())).toBe(100n);
  }, 300_000);

  it("rejects anchored-mode proofs for headers that were never anchored", async () => {
    // A later block: real header, real proof, but nobody anchored its hash.
    await rpc("evm_mine", []);
    await rpc("evm_mine", []);
    const latest = BigInt((await rpc("eth_blockNumber", [])) as string);
    const { capsules } = await anchoredClaimParts(carol, latest - 1n);
    await expect(
      voice.methods.claim(carol, BALANCE_CLAIM_TYPE, new Fr(100n), 0n).send({
        from: NO_FROM,
        sendMessagesAs: carol,
        additionalScopes: [carol, voice.address, verifier.address],
        capsules,
      }),
    ).rejects.toThrow(/uninitialized PublicImmutable/i);
  }, 120_000);

  it("reward_anchor: sponsored relay + bounty, with the per-epoch rate limit", async () => {
    const balOf = async () =>
      BigInt((await voice.methods.get_balance(carol).simulate({ from: carol })).result.toString());
    const rewardOpts = {
      from: NO_FROM as typeof NO_FROM,
      sendMessagesAs: carol,
      additionalScopes: [carol, voice.address, verifier.address],
    };
    const freshAnchor = async (blockNumber: bigint) => {
      const a = await anchorBlock({
        l1RpcUrl: network.l1RpcUrl,
        l1ChainId: network.l1ChainId,
        l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
        anchorAddress,
        blockNumber,
      });
      await waitForAnchorMessage(a.messageHash);
      return a;
    };

    // Anchor two distinct blocks UP FRONT, so the two relays below run
    // back-to-back with no time warp between them. freshAnchor's L1-finalization
    // loop advances L1/L2 time by a variable, sometimes large amount; if that ran
    // BETWEEN the relays it could cross a rate-limit epoch boundary
    // (epoch = anchor-header timestamp / ANCHOR_EPOCH_SECS), making slot 0 fresh
    // again and defeating the collision this test asserts.
    await rpc("evm_mine", []);
    const target = BigInt((await rpc("eth_blockNumber", [])) as string) - 1n;
    const a1 = await freshAnchor(target);
    await rpc("evm_mine", []);
    const target2 = BigInt((await rpc("eth_blockNumber", [])) as string) - 1n;
    const a2 = await freshAnchor(target2);

    // Relay a1 with slot 0: Voice sponsors it, carol gets the 50 dB bounty…
    const before = await balOf();
    await voice.methods
      .reward_anchor(carol, 0, new Fr(a1.blockNumber), a1.hashHi, a1.hashLo, new Fr(a1.messageIndex))
      .send(rewardOpts);
    expect(await balOf()).toBe(before + 50n);
    // …and the enqueued anchor_root actually recorded the anchor on the verifier.
    const { result: anchoredNum } = await verifier.methods
      .get_anchored_block(a1.hashHi, a1.hashLo)
      .simulate({ from: carol });
    expect(BigInt(anchoredNum.toString())).toBe(target);

    // Rate limit: reusing slot 0 in the SAME epoch — even for a2, a fresh,
    // perfectly valid anchor of a DIFFERENT block — collides on the
    // per-(pseudonym,epoch,slot) nullifier and is dropped. A pseudonym can farm at
    // most ANCHOR_RATE_LIMIT sponsored bounties per epoch (slots 0..N-1); the
    // N+1th always reuses a spent slot.
    await expect(
      voice.methods
        .reward_anchor(carol, 0, new Fr(a2.blockNumber), a2.hashHi, a2.hashLo, new Fr(a2.messageIndex))
        .send(rewardOpts),
    ).rejects.toThrow(/nullifier|duplicate|already|exist/i);
  }, 300_000);
});
