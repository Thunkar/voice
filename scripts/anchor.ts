/**
 * VoiceAnchor helpers — the L1 side of the trustless state-root anchor.
 *
 * Flow: `deployVoiceAnchor` puts the (permissionless) anchor contract on the
 * rollup's L1, pointed at an EthStateVerifier instance. `anchorBlock` calls
 * `anchor(n)` — the contract reads `blockhash(n)` on-chain, so the
 * (number, hash) binding is enforced by Ethereum — which sends an L1->L2
 * message. Once available, `relayAnchor` consumes it into the verifier's
 * anchored-blockhash map (permissionless: the consume secret is the public
 * constant ANCHOR_SECRET, mirrored in the Noir contract).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { AztecNode } from "@aztec/aztec.js/node";
import { createEthereumChain } from "@aztec/ethereum/chain";
import { createExtendedL1Client } from "@aztec/ethereum/client";
import { computeSecretHash } from "@aztec/stdlib/hash";
import { Fr } from "@aztec/foundation/curves/bn254";
import type { Hex } from "viem";

export const ANCHOR_SECRET = new Fr(1n);

const artifact = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "packages", "l1", "artifacts", "VoiceAnchor.json"),
    "utf8",
  ),
) as { abi: unknown[]; bytecode: Hex };

function l1Client(l1RpcUrl: string, l1ChainId: number, privateKey: Hex) {
  const chain = createEthereumChain([l1RpcUrl], l1ChainId);
  return createExtendedL1Client(chain.rpcUrls, privateKey, chain.chainInfo);
}

export interface AnchorDeployParams {
  node: AztecNode;
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  /** The EthStateVerifier (L2) that will consume the anchor messages. */
  l2Verifier: { toString(): string };
}

export async function deployVoiceAnchor(params: AnchorDeployParams): Promise<Hex> {
  const { l1ContractAddresses, rollupVersion } = await params.node.getNodeInfo();
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const hash = await client.deployContract({
    abi: artifact.abi as never,
    bytecode: artifact.bytecode,
    args: [
      l1ContractAddresses.inboxAddress.toString(),
      params.l2Verifier.toString(),
      BigInt(rollupVersion.toString()),
    ] as never,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error("VoiceAnchor deploy produced no address");
  return receipt.contractAddress;
}

export interface AnchoredBlock {
  blockNumber: bigint;
  blockHash: Hex;
  /** blockhash split for the L2 call: first/last 16 bytes as fields. */
  hashHi: Fr;
  hashLo: Fr;
  /** L1->L2 message credentials for `anchor_root`. */
  messageHash: Fr;
  messageIndex: bigint;
}

export function splitHash32(hash: Hex): { hi: Fr; lo: Fr } {
  const clean = hash.replace(/^0x/, "").padStart(64, "0");
  return {
    hi: Fr.fromString("0x" + clean.slice(0, 32)),
    lo: Fr.fromString("0x" + clean.slice(32)),
  };
}

/**
 * Post (blockNumber, blockhash(blockNumber)) to L2. `blockNumber` must be one
 * of the 256 most recent L1 blocks (EVM blockhash window).
 */
export async function anchorBlock(params: {
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  anchorAddress: Hex;
  blockNumber: bigint;
}): Promise<AnchoredBlock> {
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const secretHash = await computeSecretHash(ANCHOR_SECRET);
  const { result, request } = await client.simulateContract({
    address: params.anchorAddress,
    abi: artifact.abi as never,
    functionName: "anchor" as never,
    args: [params.blockNumber, secretHash.toString()] as never,
    account: client.account,
  });
  const txHash = await client.writeContract(request as never);
  await client.waitForTransactionReceipt({ hash: txHash });

  const [blockHash, messageHash, messageIndex] = result as unknown as [Hex, Hex, bigint];
  const { hi, lo } = splitHash32(blockHash);
  return {
    blockNumber: params.blockNumber,
    blockHash,
    hashHi: hi,
    hashLo: lo,
    messageHash: Fr.fromString(messageHash),
    messageIndex,
  };
}
