/**
 * Shared trustless-anchor plumbing for the EthStateVerifier integration tests.
 *
 * There is no admin state-root attestation anymore — every state root is proven
 * by opening a block header against a VoiceAnchor-anchored blockhash. This helper
 * captures the (proven) flow the balance test established: deploy the
 * permissionless VoiceAnchor on the test anvil, bind it once (admin set_portal),
 * then per proof anchor the block the proof roots at, wait for the L1->L2 message
 * to finalize, and relay it into the verifier's anchored-blockhash map.
 */
import { Fr } from "@aztec/aztec.js/fields";
import { EthAddress } from "@aztec/aztec.js/addresses";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import type { AztecNode } from "@aztec/aztec.js/node";
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";

import { anchorBlock, deployVoiceAnchor } from "../../scripts/anchor.ts";
import { LOCAL_L1_FUNDER_KEY } from "../../scripts/networks.ts";

/** Minimal shape of the verifier contract this helper drives (set_portal /
 *  anchor_root). Kept structural so callers pass their generated contract. */
interface AnchorVerifier {
  address: AztecAddress;
  methods: {
    set_portal: (portal: EthAddress) => { send: (opts: { from: AztecAddress }) => Promise<unknown> };
    anchor_root: (
      blockNumber: Fr,
      hashHi: Fr,
      hashLo: Fr,
      messageLeafIndex: Fr,
    ) => { send: (opts: { from: AztecAddress }) => Promise<unknown> };
  };
}

/** A raw JSON-RPC caller against the test anvil (throws on RPC error). */
export function l1Rpc(l1RpcUrl: string) {
  return async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await fetch(l1RpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  };
}

/** Deploy the permissionless VoiceAnchor on the test anvil and bind it to the
 *  verifier via the admin's init-once `set_portal`. Returns the L1 address. */
export async function deployAndBindAnchor(opts: {
  node: AztecNode;
  l1RpcUrl: string;
  l1ChainId: number;
  verifier: AnchorVerifier;
  admin: AztecAddress;
}): Promise<`0x${string}`> {
  const anchorAddress = await deployVoiceAnchor({
    node: opts.node,
    l1RpcUrl: opts.l1RpcUrl,
    l1ChainId: opts.l1ChainId,
    l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    l2Verifier: opts.verifier.address,
  });
  await opts.verifier.methods.set_portal(EthAddress.fromString(anchorAddress)).send({ from: opts.admin });
  return anchorAddress;
}

/**
 * Anchor `blockNumber` via VoiceAnchor, wait for the L1->L2 message to become
 * consumable, and relay `anchor_root` into the verifier so proofs can open that
 * block's header. `nudge` must submit a cheap state-changing L2 tx each poll so
 * the automine sequencer produces a block that pulls in finalized L1 messages.
 */
export async function anchorAndRelay(opts: {
  node: AztecNode;
  l1RpcUrl: string;
  l1ChainId: number;
  anchorAddress: `0x${string}`;
  blockNumber: bigint;
  verifier: AnchorVerifier;
  admin: AztecAddress;
  nudge: () => Promise<unknown>;
}): Promise<void> {
  const anchored = await anchorBlock({
    l1RpcUrl: opts.l1RpcUrl,
    l1ChainId: opts.l1ChainId,
    l1PrivateKey: LOCAL_L1_FUNDER_KEY as `0x${string}`,
    anchorAddress: opts.anchorAddress,
    blockNumber: opts.blockNumber,
  });
  const rpc = l1Rpc(opts.l1RpcUrl);
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    if (await isL1ToL2MessageReady(opts.node, anchored.messageHash)) {
      ready = true;
      break;
    }
    await rpc("evm_increaseTime", [36]);
    await rpc("evm_mine", []);
    await opts.nudge();
  }
  if (!ready) throw new Error("anchor message never became available");
  await opts.verifier.methods
    .anchor_root(
      new Fr(anchored.blockNumber),
      anchored.hashHi,
      anchored.hashLo,
      new Fr(anchored.messageIndex),
    )
    .send({ from: opts.admin });
}
