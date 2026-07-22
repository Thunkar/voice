/**
 * Top-up: bridge Fee Juice from L1 to the Voice contract and mint dB for it —
 * the "pay with currency" leg of the economics, and the way the sponsorship
 * reserve grows. The tx pays for itself out of the claimed juice
 * (FeeJuice.claim_and_end_setup), so top-ups work even for unfunded users and
 * an empty reserve. Until now this entrypoint was compile-only coverage.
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
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";
import { FeeJuiceContract } from "@aztec/aztec.js/protocol";
import type { AztecAddress } from "@aztec/aztec.js/addresses";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import { LOCAL_L1_FUNDER_KEY } from "../../scripts/networks.ts";
import { bridgeFeeJuice } from "../../lib/aztec-kit/bridging/utils.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import { stringToFields, NAME_FIELDS } from "../../packages/contracts/lib/encoding.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x70bn);

const CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 100n,
  wei_per_db: 10n ** 15n,
};

const SUPPORTER_CLAIM_TYPE = 17n;

let network: LocalNetwork;
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let alice: AztecAddress;
let voice: VoiceContract;
let supportSoFar = 0n; // running total the supporter badge should equal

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

  const secret = Fr.random();
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  alice = account.address;
  await voice.methods.register(alice, stringToFields("alice", NAME_FIELDS)).send({
    from: NO_FROM,
    sendMessagesAs: alice,
    additionalScopes: [alice, voice.address],
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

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

/** Nudge L1 time + L2 blocks until the bridged deposit is consumable. */
async function waitForMessage(messageHash: `0x${string}`) {
  const hash = Fr.fromHexString(messageHash);
  for (let i = 0; i < 90; i++) {
    if (await isL1ToL2MessageReady(network.node, hash)) return;
    await rpc("evm_increaseTime", [36]);
    await rpc("evm_mine", []);
    // cheapest admin L2 tx to make the sequencer produce a block (grant is gone).
    await voice.methods.set_config(CONFIG).send({ from: admin });
  }
  throw new Error("bridged deposit never became available");
}

describe("Top-up (bridge FJ -> dB), self-paying", () => {
  it("mints dB for a bridged deposit and grows the reserve", async () => {
    const before = await voice.methods.get_balance(alice).simulate({ from: alice });
    const feeJuice = FeeJuiceContract.at(wallet);
    const { result: reserveBefore } = await feeJuice.methods
      .balance_of_public(voice.address)
      .simulate({ from: admin });

    const { claim } = await bridgeFeeJuice({
      node: network.node,
      l1RpcUrl: network.l1RpcUrl,
      l1ChainId: network.l1ChainId,
      recipient: voice.address,
      l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    });
    await waitForMessage(claim.messageHash);

    await voice.methods
      .topup(alice, claim.claimAmount, claim.claimSecret, new Fr(claim.messageLeafIndex))
      .send({
        from: NO_FROM,
        sendMessagesAs: alice,
        additionalScopes: [alice, voice.address],
      });

    const expectedDb = claim.claimAmount / CONFIG.wei_per_db;
    const after = await voice.methods.get_balance(alice).simulate({ from: alice });
    expect(BigInt(after.result.toString()) - BigInt(before.result.toString())).toBe(expectedDb);

    // the claimed juice landed on Voice (minus this tx's fee, which Voice paid)
    const { result: reserveAfter } = await feeJuice.methods
      .balance_of_public(voice.address)
      .simulate({ from: admin });
    expect(BigInt(reserveAfter.toString())).toBeGreaterThan(BigInt(reserveBefore.toString()));

    // supply audit counts the mint
    const { result: supply } = await voice.methods.get_supply().simulate({ from: admin });
    expect(BigInt(supply[0].toString())).toBeGreaterThanOrEqual(expectedDb);

    // the top-up attached the supporter pseudoclaim = the bridged FJ (wei)
    const { result: pid } = await voice.methods.get_pseudonym_id(alice).simulate({ from: alice });
    const { result: support } = await voice.methods
      .get_claim(pid, SUPPORTER_CLAIM_TYPE)
      .simulate({ from: alice });
    expect(BigInt(support.toString())).toBe(claim.claimAmount);
    supportSoFar = claim.claimAmount;
  }, 300_000);

  it("accumulates the supporter badge across top-ups (cumulative FJ)", async () => {
    const { claim } = await bridgeFeeJuice({
      node: network.node,
      l1RpcUrl: network.l1RpcUrl,
      l1ChainId: network.l1ChainId,
      recipient: voice.address,
      l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    });
    await waitForMessage(claim.messageHash);

    await voice.methods
      .topup(alice, claim.claimAmount, claim.claimSecret, new Fr(claim.messageLeafIndex))
      .send({ from: NO_FROM, sendMessagesAs: alice, additionalScopes: [alice, voice.address] });

    const { result: pid } = await voice.methods.get_pseudonym_id(alice).simulate({ from: alice });
    const { result: support } = await voice.methods
      .get_claim(pid, SUPPORTER_CLAIM_TYPE)
      .simulate({ from: alice });
    expect(BigInt(support.toString())).toBe(supportSoFar + claim.claimAmount);
  }, 300_000);
});
