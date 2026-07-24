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
import { parseEventLogs, type Hex } from "viem";

import { withL1Lock } from "../lib/aztec-kit/l1-lock.ts";

export const ANCHOR_SECRET = new Fr(1n);

/** True when `err` (any depth of viem's nested `cause` chain) is a "nonce too
 *  low" RPC rejection. Seen sporadically against local anvil under load — the
 *  client has no nonce manager (see l1-lock.ts), so it re-reads the `pending`
 *  nonce fresh on every call; a stale read here is anvil-side bookkeeping
 *  lag, not a client-side race (withL1Lock already serializes submit+receipt). */
function isNonceTooLow(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 10 && cur; i++) {
    const details = (cur as { details?: unknown }).details;
    if (typeof details === "string" && details.includes("nonce too low")) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Run a locked L1 write, retrying the WHOLE callback (fresh nonce read included)
 *  a few times if anvil reports "nonce too low" — a plain transport-level retry
 *  would just resubmit the same stale nonce and fail identically. */
async function withL1LockRetrying<T>(key: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withL1Lock(key, fn);
    } catch (err) {
      if (attempt >= 5 || !isNonceTooLow(err)) throw err;
    }
  }
}

// The Aztec Inbox's message event. The leaf `hash` + `index` here are the GROUND
// TRUTH for the L1→L2 message; we must NOT use the values returned by
// `simulateContract`, because the Inbox leaf incorporates the global message
// index, so a concurrent insert (e.g. another anchor tx from the same run) between
// simulate and execute makes the simulated hash stale — the message then never
// "arrives" when we wait on that wrong hash. Reading the event off the receipt is
// race-proof.
const MESSAGE_SENT_EVENT = {
  type: "event",
  name: "MessageSent",
  anonymous: false,
  inputs: [
    { name: "checkpointNumber", type: "uint256", indexed: true },
    { name: "index", type: "uint256", indexed: false },
    { name: "hash", type: "bytes32", indexed: true },
    { name: "rollingHash", type: "bytes16", indexed: false },
  ],
} as const;

/** Extract the real (hash, index) of the L1→L2 message from an anchor tx receipt. */
function messageFromReceipt(logs: readonly unknown[]): { hash: Fr; index: bigint } {
  const sent = parseEventLogs({ abi: [MESSAGE_SENT_EVENT], eventName: "MessageSent", logs: logs as never });
  if (sent.length === 0) {
    throw new Error("anchor tx emitted no Inbox MessageSent event — did it revert or hit the wrong Inbox?");
  }
  const { hash, index } = sent[0].args as unknown as { hash: Hex; index: bigint };
  return { hash: Fr.fromString(hash), index };
}

const l1Artifact = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "..", "packages", "l1", "artifacts", `${name}.json`),
      "utf8",
    ),
  ) as { abi: unknown[]; bytecode: Hex };

const artifact = l1Artifact("VoiceAnchor");
const registryAnchorArtifact = l1Artifact("RegistryAnchor");
const mockRootRegistryArtifact = l1Artifact("MockRootRegistry");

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
  const receipt = await withL1LockRetrying(params.l1PrivateKey, async () => {
    const hash = await client.deployContract({
      abi: artifact.abi as never,
      bytecode: artifact.bytecode,
      args: [
        l1ContractAddresses.inboxAddress.toString(),
        params.l2Verifier.toString(),
        BigInt(rollupVersion.toString()),
      ] as never,
    });
    return client.waitForTransactionReceipt({ hash });
  });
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
  const receipt = await withL1LockRetrying(params.l1PrivateKey, async () => {
    const txHash = await client.writeContract(request as never);
    return client.waitForTransactionReceipt({ hash: txHash });
  });
  if (receipt.status !== "success") throw new Error(`anchor tx ${receipt.transactionHash} reverted`);

  // blockHash is deterministic (blockhash(n)); the message hash/index come from
  // the receipt event (simulate's values are index-stale under concurrency).
  const [blockHash] = result as unknown as [Hex];
  const { hash: messageHash, index: messageIndex } = messageFromReceipt(receipt.logs);
  const { hi, lo } = splitHash32(blockHash);
  return {
    blockNumber: params.blockNumber,
    blockHash,
    hashHi: hi,
    hashLo: lo,
    messageHash,
    messageIndex,
  };
}

// ── RegistryAnchor: the trustless anchor for zkPassport's registry roots ─────
// Same L1->L2 pattern as VoiceAnchor: the L2 recipient (ZkPassportVerifier) is
// baked into the anchor at construction, and the verifier binds the anchor's
// address once via its admin `set_portal`. On local/testnet a MockRootRegistry
// stands in for zkPassport's Ethereum RootRegistry.

const CERTIFICATE_REGISTRY_ID = ("0x" + (1n).toString(16).padStart(64, "0")) as Hex;
const CIRCUIT_REGISTRY_ID = ("0x" + (2n).toString(16).padStart(64, "0")) as Hex;

/** Deploy a MockRootRegistry (local/testnet) and seed the certificate (id 1) +
 *  circuit (id 2) roots — use the roots the fixture proof carries. */
export async function deployMockRootRegistry(params: {
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  certRoot: Hex;
  circuitRoot: Hex;
}): Promise<Hex> {
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const deployReceipt = await withL1LockRetrying(params.l1PrivateKey, async () => {
    const hash = await client.deployContract({
      abi: mockRootRegistryArtifact.abi as never,
      bytecode: mockRootRegistryArtifact.bytecode,
      args: [] as never,
    });
    return client.waitForTransactionReceipt({ hash });
  });
  if (!deployReceipt.contractAddress) throw new Error("MockRootRegistry deploy produced no address");
  const registry = deployReceipt.contractAddress;
  for (const [id, root] of [
    [CERTIFICATE_REGISTRY_ID, params.certRoot],
    [CIRCUIT_REGISTRY_ID, params.circuitRoot],
  ] as const) {
    const { request } = await client.simulateContract({
      address: registry,
      abi: mockRootRegistryArtifact.abi as never,
      functionName: "setRoot" as never,
      args: [id, root] as never,
      account: client.account,
    });
    await withL1LockRetrying(params.l1PrivateKey, async () => {
      const tx = await client.writeContract(request as never);
      return client.waitForTransactionReceipt({ hash: tx });
    });
  }
  return registry;
}

/** Deploy RegistryAnchor pointed at a RootRegistry (mock or the real one) and
 *  baked with the L2 ZkPassportVerifier that will consume its messages. */
export async function deployRegistryAnchor(params: {
  node: AztecNode;
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  rootRegistry: Hex;
  /** The EthStateVerifier-style L2 recipient (ZkPassportVerifier). */
  l2Verifier: { toString(): string };
}): Promise<Hex> {
  const { l1ContractAddresses, rollupVersion } = await params.node.getNodeInfo();
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const receipt = await withL1LockRetrying(params.l1PrivateKey, async () => {
    const hash = await client.deployContract({
      abi: registryAnchorArtifact.abi as never,
      bytecode: registryAnchorArtifact.bytecode,
      args: [
        l1ContractAddresses.inboxAddress.toString(),
        params.rootRegistry,
        params.l2Verifier.toString(),
        BigInt(rollupVersion.toString()),
      ] as never,
    });
    return client.waitForTransactionReceipt({ hash });
  });
  if (!receipt.contractAddress) throw new Error("RegistryAnchor deploy produced no address");
  return receipt.contractAddress;
}

export interface AnchoredRoots {
  certRoot: Fr;
  circuitRoot: Fr;
  messageHash: Fr;
  messageIndex: bigint;
}

/** Read the current registry roots on L1 and post them to the baked-in L2
 *  recipient (the ZkPassportVerifier) as an L1->L2 message. Permissionless. */
export async function anchorRoots(params: {
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  anchorAddress: Hex;
}): Promise<AnchoredRoots> {
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const secretHash = await computeSecretHash(ANCHOR_SECRET);
  const { result, request } = await client.simulateContract({
    address: params.anchorAddress,
    abi: registryAnchorArtifact.abi as never,
    functionName: "anchorRoots" as never,
    args: [secretHash.toString()] as never,
    account: client.account,
  });
  const receipt = await withL1LockRetrying(params.l1PrivateKey, async () => {
    const txHash = await client.writeContract(request as never);
    return client.waitForTransactionReceipt({ hash: txHash });
  });
  if (receipt.status !== "success") {
    throw new Error(`anchorRoots tx ${receipt.transactionHash} reverted`);
  }

  // Roots are deterministic contract returns; the message hash/index come from
  // the receipt event (simulate's values are index-stale under concurrency).
  const [certRoot, circuitRoot] = result as unknown as [Hex, Hex];
  const { hash: messageHash, index: messageIndex } = messageFromReceipt(receipt.logs);
  return {
    certRoot: Fr.fromString(certRoot),
    circuitRoot: Fr.fromString(circuitRoot),
    messageHash,
    messageIndex,
  };
}

/** Read the roots the RegistryAnchor would post *right now* — read-only, no L1
 *  write. Mirrors `anchorRoots`' read (`latestRoot(1/2)` off the anchor's bound
 *  RootRegistry) so callers can detect a zkPassport root rotation (the anchored
 *  roots gone stale) without spending gas or emitting a message. */
export async function readAnchorRoots(params: {
  l1RpcUrl: string;
  l1ChainId: number;
  l1PrivateKey: Hex;
  anchorAddress: Hex;
}): Promise<{ certRoot: Fr; circuitRoot: Fr }> {
  const client = l1Client(params.l1RpcUrl, params.l1ChainId, params.l1PrivateKey);
  const secretHash = await computeSecretHash(ANCHOR_SECRET);
  const { result } = await client.simulateContract({
    address: params.anchorAddress,
    abi: registryAnchorArtifact.abi as never,
    functionName: "anchorRoots" as never,
    args: [secretHash.toString()] as never,
    account: client.account,
  });
  const [certRoot, circuitRoot] = result as unknown as [Hex, Hex];
  return { certRoot: Fr.fromString(certRoot), circuitRoot: Fr.fromString(circuitRoot) };
}
