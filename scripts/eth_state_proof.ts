/**
 * Fetches an Ethereum account proof (eth_getProof) and encodes it into the
 * field layout the EthStateVerifier's `BalanceClaimHints` capsule expects.
 * Node/account encoding vendored from aztec-packages'
 * simulator/src/public/avm/fixtures/account_proof_fetcher.ts (MIT).
 */
import {
  concatHex,
  createPublicClient,
  fromRlp,
  hexToBytes,
  http,
  keccak256,
  namehash,
  pad,
  toHex,
  toRlp,
} from "viem";
import type { Hex } from "viem";
import { Fr } from "@aztec/foundation/curves/bn254";
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";
import { Capsule } from "@aztec/stdlib/tx";
import type { AztecAddress } from "@aztec/aztec.js/addresses";

export const MAX_ACCOUNT_PROOF_LENGTH = 15;
export const MAX_STORAGE_PROOF_LENGTH = 10;

/** Capsule-key separators for per-node MPT capsules — must match the Noir
 * `ACCOUNT_NODE_SEP` / `STORAGE_NODE_SEP` in eth_state_verifier. */
export const ACCOUNT_NODE_SEP = 200n;
export const STORAGE_NODE_SEP = 201n;
/** Mirrors MAX_HEADER_LENGTH in eth_state_verifier. */
export const MAX_HEADER_LENGTH = 768;

function padTo(arr: number[], len: number): number[] {
  return [...arr, ...Array(Math.max(0, len - arr.length)).fill(0)].slice(0, len);
}

function toBytes(hex: `0x${string}`): number[] {
  return Array.from(hexToBytes(hex));
}

function bytesToU64s(bytes: number[]): bigint[] {
  const padded = padTo(bytes, 32);
  return Array.from({ length: 4 }, (_, i) => {
    let val = 0n;
    for (let j = 0; j < 8; j++) {
      val += BigInt(padded[i * 8 + j]) << BigInt(j * 8);
    }
    return val;
  });
}

function toBytesAndLen(val: bigint): { bytes: number[]; length: number } {
  if (val === 0n) return { bytes: [0], length: 0 };
  let hex = val.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return { bytes: toBytes(`0x${hex}`), length: hex.length / 2 };
}

/**
 * The state root the account proof actually roots at, plus the block whose
 * header carries it — the block an anchored proof must anchor. Derived from the
 * proof's root node rather than `block.stateRoot` so it always matches the
 * returned nodes: a spec-compliant node roots at `block`; anvil's HISTORICAL
 * eth_getProof roots one block ahead (its per-block state bookkeeping is shifted
 * by one). `getNext` fetches block N+1 only when the shift is detected.
 */
async function anchoredRoot(
  rootRlp: `0x${string}`,
  block: { number: bigint; stateRoot: `0x${string}` },
  getNext: () => Promise<{ number: bigint; stateRoot: `0x${string}` }>,
): Promise<{ stateRoot: bigint[]; anchorBlockNumber: bigint }> {
  const rootHash = keccak256(rootRlp);
  let anchorBlockNumber = block.number;
  if (rootHash !== block.stateRoot) {
    const next = await getNext();
    if (next.stateRoot !== rootHash) {
      throw new Error(
        `Account proof root ${rootHash} matches neither block ${block.number} nor ${next.number} stateRoot`,
      );
    }
    anchorBlockNumber = next.number;
  }
  return { stateRoot: bytesToU64s(toBytes(rootHash)), anchorBlockNumber };
}

interface EncodedNode {
  rows: bigint[][]; // 16 x 4 u64 limbs
  rowExist: boolean[];
  nodeType: number;
}

function parseNode(rlp: `0x${string}`): EncodedNode {
  const decoded = fromRlp(rlp) as `0x${string}`[];
  const rows: number[][] = Array(16)
    .fill(0)
    .map(() => Array(32).fill(0));
  const rowExist = Array(16).fill(false);
  let nodeType = 0;

  if (decoded.length === 17) {
    for (let i = 0; i < 16; i++) {
      if (decoded[i] !== "0x") {
        rowExist[i] = true;
        rows[i] = padTo(toBytes(decoded[i]), 32);
      }
    }
  } else if (decoded.length === 2) {
    const keyBytes = toBytes(decoded[0]);
    const prefix = keyBytes[0];
    if (prefix >> 4 >= 2) throw new Error("Unsupported: leaf node in proof path");
    nodeType = 1;
    rows[0][0] = prefix >> 4;
    rows[0][8] = prefix & 0x0f;
    rows[0][16] = keyBytes.length - 1;
    for (let i = 1; i < keyBytes.length && i < 32; i++) {
      rows[1][i - 1] = keyBytes[i];
    }
    rows[2] = padTo(toBytes(decoded[1]), 32);
    rowExist[0] = rowExist[1] = rowExist[2] = true;
  }
  return { rows: rows.map(bytesToU64s), rowExist, nodeType };
}

/** One MPT node → its 81-field Noir `Node` serialization (rows[16][4]=64 ‖
 * row_exist[16]=16 ‖ node_type=1). */
function serializeNode(n: EncodedNode): Fr[] {
  const fields: Fr[] = [];
  for (const row of n.rows) for (const v of row) fields.push(new Fr(v));
  for (const ex of n.rowExist) fields.push(new Fr(ex ? 1n : 0n));
  fields.push(new Fr(BigInt(n.nodeType)));
  return fields;
}

/** Real path nodes (leaf excluded), each serialized to 81 fields — for the
 * per-index capsules the chunked `verify_path_recursively` loads. */
function parseNodes(rlpNodes: readonly `0x${string}`[]): Fr[][] {
  return rlpNodes.slice(0, -1).map(parseNode).map(serializeNode);
}

/**
 * Per-index node capsules for an MPT walk, matching Noir `verify_path_recursively`:
 * key = `poseidon2([sep, i])`, scope = `user`, data = the node's 81 fields.
 * `sep` is ACCOUNT_NODE_SEP or STORAGE_NODE_SEP.
 */
export async function nodeCapsules(
  verifier: AztecAddress,
  user: AztecAddress,
  sep: bigint,
  nodes: Fr[][],
): Promise<Capsule[]> {
  const caps: Capsule[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const key = await poseidon2Hash([new Fr(sep), new Fr(BigInt(i))]);
    caps.push(new Capsule(verifier, key, nodes[i], user));
  }
  return caps;
}

export interface AccountProofData {
  stateRoot: bigint[]; // 4 limbs
  blockNumber: bigint;
  blockHash: `0x${string}`;
  /** The block whose header carries `stateRoot` — the block an anchored proof
   * must anchor. Equals `blockNumber` on spec-compliant nodes; `blockNumber + 1`
   * on anvil, whose historical eth_getProof roots one block ahead of the header. */
  anchorBlockNumber: bigint;
  /** Flattened fields for the capsule, in BalanceClaimHints order (after sig) —
   * state_root ‖ account ‖ node_length (no node arrays; those ride per-index
   * capsules built from `accountNodes` via `nodeCapsules`). */
  proofFields: Fr[];
  /** Real account-proof path nodes (81 fields each) for the per-index capsules. */
  accountNodes: Fr[][];
  balanceWei: bigint;
}

/**
 * Builds the post-signature portion of the BalanceClaimHints capsule:
 * state_root(4) ‖ account{nonce(8), balance(32), address(20), nonce_length,
 * balance_length, storage_hash(4), code_hash(4)} ‖ nodes(11×81) ‖ node_length.
 * Always trustless-anchor mode: the state root is proven by opening the block
 * header (a HeaderHints capsule) against a VoiceAnchor-anchored blockhash, so
 * `blockNumber` should pin the proof to a block that will be anchored.
 */
export async function fetchAccountProof(
  rpcUrl: string,
  address: `0x${string}`,
  opts: { blockNumber?: bigint } = {},
): Promise<AccountProofData> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const block = await client.getBlock(
    opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {},
  );
  const proof = await client.getProof({
    address,
    storageKeys: [],
    blockNumber: block.number,
  });

  const pathLen = proof.accountProof.length - 1; // leaf excluded, recomputed in-circuit
  if (pathLen > MAX_ACCOUNT_PROOF_LENGTH) {
    throw new Error(`Account proof too deep: ${pathLen}`);
  }
  const accountNodes = parseNodes(proof.accountProof);

  const nonce = toBytesAndLen(BigInt(proof.nonce));
  const balance = toBytesAndLen(proof.balance);

  const { stateRoot, anchorBlockNumber } = await anchoredRoot(
    proof.accountProof[0],
    block,
    () => client.getBlock({ blockNumber: block.number + 1n }),
  );

  const fields: (bigint | number | boolean)[] = [
    ...stateRoot,
    // Account, in Noir struct order
    ...padTo(nonce.bytes, 8),
    ...padTo(balance.bytes, 32),
    ...toBytes(address),
    nonce.length,
    balance.length,
    ...bytesToU64s(toBytes(proof.storageHash)),
    ...bytesToU64s(toBytes(proof.codeHash)),
    pathLen,
  ];

  return {
    stateRoot,
    blockNumber: block.number,
    blockHash: block.hash,
    anchorBlockNumber,
    proofFields: fields.map((f) =>
      new Fr(typeof f === "boolean" ? (f ? 1n : 0n) : BigInt(f)),
    ),
    accountNodes,
    balanceWei: proof.balance,
  };
}

// ── Block headers (trustless-anchor mode) ─────────────────────────────────

export interface HeaderData {
  /** Raw header RLP bytes; keccak(header) == blockHash, checked here. */
  header: number[];
  blockHash: `0x${string}`;
  blockNumber: bigint;
  stateRoot: bigint[]; // 4 limbs
}

/**
 * The exact header RLP for a block, for the HeaderHints capsule. Tries
 * `debug_getRawHeader` first (geth/reth), falls back to re-encoding the
 * JSON-RPC block fields; either way the result is verified to keccak to the
 * block's hash before it's returned.
 */
export async function fetchHeaderRlp(
  rpcUrl: string,
  blockNumber: bigint,
): Promise<HeaderData> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const block = await client.getBlock({ blockNumber });

  let raw: Hex | undefined;
  try {
    raw = (await client.request({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      method: "debug_getRawHeader" as any,
      params: [toHex(blockNumber)] as never,
    })) as Hex;
  } catch {
    // header items in yellow-paper order; ints minimal-BE, post-London fields
    // appended only when the block carries them
    const int = (v: bigint | number) => (BigInt(v) === 0n ? "0x" : toHex(BigInt(v)));
    const items: Hex[] = [
      block.parentHash,
      block.sha3Uncles,
      block.miner,
      block.stateRoot,
      block.transactionsRoot,
      block.receiptsRoot,
      block.logsBloom,
      int(block.difficulty),
      int(block.number),
      int(block.gasLimit),
      int(block.gasUsed),
      int(block.timestamp),
      block.extraData,
      block.mixHash,
      block.nonce,
    ];
    if (block.baseFeePerGas != null) items.push(int(block.baseFeePerGas));
    if (block.withdrawalsRoot != null) items.push(block.withdrawalsRoot);
    if (block.blobGasUsed != null) items.push(int(block.blobGasUsed));
    if (block.excessBlobGas != null) items.push(int(block.excessBlobGas));
    if (block.parentBeaconBlockRoot != null) items.push(block.parentBeaconBlockRoot);
    // Prague field, newer than viem's Block type
    const requestsHash = (block as unknown as { requestsHash?: Hex }).requestsHash;
    if (requestsHash != null) items.push(requestsHash);
    raw = toRlp(items);
  }

  if (keccak256(raw) !== block.hash) {
    throw new Error(
      `Header RLP for block ${blockNumber} does not keccak to its blockhash (RPC field drift?)`,
    );
  }
  const header = toBytes(raw);
  if (header.length > MAX_HEADER_LENGTH) {
    throw new Error(`Header too long: ${header.length} > ${MAX_HEADER_LENGTH}`);
  }
  return {
    header,
    blockHash: block.hash,
    blockNumber,
    stateRoot: bytesToU64s(toBytes(block.stateRoot)),
  };
}

/** HeaderHints capsule fields: header padded to MAX_HEADER_LENGTH ‖ length. */
export function headerCapsuleFields(header: number[]): Fr[] {
  return [...padTo(header, MAX_HEADER_LENGTH), header.length].map((f) => new Fr(BigInt(f)));
}

// ── ENS ownership proof (against a mock registry planted on anvil) ────────

function accountFields(
  proof: {
    nonce: bigint | number;
    balance: bigint;
    storageHash: `0x${string}`;
    codeHash: `0x${string}`;
  },
  address: `0x${string}`,
): (bigint | number)[] {
  const nonce = toBytesAndLen(BigInt(proof.nonce));
  const balance = toBytesAndLen(proof.balance);
  return [
    ...padTo(nonce.bytes, 8),
    ...padTo(balance.bytes, 32),
    ...toBytes(address),
    nonce.length,
    balance.length,
    ...bytesToU64s(toBytes(proof.storageHash)),
    ...bytesToU64s(toBytes(proof.codeHash)),
  ];
}

export interface EnsProofData {
  stateRoot: bigint[];
  blockNumber: bigint;
  /** Block whose header carries `stateRoot` — the block to anchor (see anchoredRoot). */
  anchorBlockNumber: bigint;
  node: `0x${string}`;
  /** EnsAccountHints fields (capsule slot 2): state_root ‖ registry account ‖
   * account_node_length (nodes ride per-index capsules). */
  accountFields: Fr[];
  /** EnsStorageHints fields AFTER the signature (capsule slot 3). */
  storageFields: Fr[];
  /** Registry account-proof path nodes (81 fields each), for per-index capsules. */
  accountNodes: Fr[][];
  /** Owner-slot storage-proof path nodes (81 fields each), for per-index capsules. */
  storageNodes: Fr[][];
}

/**
 * Fetch + encode an ENS ownership proof for `<label>.eth` against a registry
 * whose `records` mapping is at slot 0 (owner at offset 0) — the layout the
 * EthStateVerifier ENS claim proves. Read-only: works against any registry with
 * that layout (our Sepolia MockEnsRegistry, or a local one the tests plant).
 * `blockNumber` pins the proof to the block that will be anchored (the state
 * root is always proven by opening that block's header — trustless-anchor mode).
 */
export async function buildEnsProof(
  rpcUrl: string,
  registry: `0x${string}`,
  name: string,
  opts: { blockNumber?: bigint } = {},
): Promise<EnsProofData> {
  const label = name.replace(/\.eth$/, "");
  const node = namehash(name);
  // records mapping at slot 0: slot = keccak(node ‖ uint256(0))
  const slotKey = keccak256(concatHex([node, pad("0x0")]));

  const client = createPublicClient({ transport: http(rpcUrl) });
  const block = await client.getBlock(
    opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {},
  );
  const proof = await client.getProof({
    address: registry,
    storageKeys: [slotKey],
    blockNumber: block.number,
  });

  const acctPathLen = proof.accountProof.length - 1;
  const storagePathLen = proof.storageProof[0].proof.length - 1;
  if (acctPathLen > MAX_ACCOUNT_PROOF_LENGTH || storagePathLen > MAX_STORAGE_PROOF_LENGTH) {
    throw new Error(`ENS proof too deep: acct ${acctPathLen}, storage ${storagePathLen}`);
  }

  const { stateRoot, anchorBlockNumber } = await anchoredRoot(
    proof.accountProof[0],
    block,
    () => client.getBlock({ blockNumber: block.number + 1n }),
  );
  const ownerVal = toBytesAndLen(BigInt(proof.storageProof[0].value));
  const labelBytes = Array.from(new TextEncoder().encode(label));
  if (labelBytes.length > 31) throw new Error("ENS label too long");

  const toFr = (arr: (bigint | number | boolean)[]) =>
    arr.map((f) => new Fr(typeof f === "boolean" ? (f ? 1n : 0n) : BigInt(f)));

  // EnsAccountHints (slot 2): state_root, registry account, node count.
  const accountCapsule: (bigint | number | boolean)[] = [
    ...stateRoot,
    ...accountFields(proof, registry),
    acctPathLen,
  ];
  // EnsStorageHints tail (slot 3, after the signature): owner slot, node count,
  // label.
  const storageCapsule: (bigint | number | boolean)[] = [
    ...padTo(ownerVal.bytes, 32),
    ownerVal.length,
    storagePathLen,
    ...padTo(labelBytes, 31),
    labelBytes.length,
  ];

  return {
    stateRoot,
    blockNumber: block.number,
    anchorBlockNumber,
    node,
    accountFields: toFr(accountCapsule),
    storageFields: toFr(storageCapsule),
    accountNodes: parseNodes(proof.accountProof),
    storageNodes: parseNodes(proof.storageProof[0].proof),
  };
}

/**
 * Test-only: plant `records[namehash(name)] = owner` in a mock ENS registry on
 * anvil (plus filler records so the storage trie branches), then delegate to
 * {@link buildEnsProof}. On real networks the registry already holds the record,
 * so the browser calls `buildEnsProof` directly.
 */
export async function fetchEnsProof(
  rpcUrl: string,
  registry: `0x${string}`,
  name: string,
  owner: `0x${string}`,
  opts: { blockNumber?: bigint } = {},
): Promise<EnsProofData> {
  const node = namehash(name);
  const slotKey = keccak256(concatHex([node, pad("0x0")]));
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await res.json()) as { result?: unknown; error?: { message: string } };
  };
  await rpc("anvil_setStorageAt", [registry, slotKey, pad(owner)]);
  for (let i = 1; i <= 12; i++) {
    const dummyKey = keccak256(concatHex([namehash(`voicefiller${i}.eth`), pad("0x0")]));
    await rpc("anvil_setStorageAt", [
      registry,
      dummyKey,
      pad(`0x${i.toString(16).padStart(40, "0")}`),
    ]);
  }
  await rpc("anvil_setNonce", [registry, "0x1"]);
  await rpc("anvil_mine", [1]);
  return buildEnsProof(rpcUrl, registry, name, opts);
}

// ── ERC-20 / ERC-721 balance proof (against a mock token planted on anvil) ──

export interface TokenBalanceProofData {
  stateRoot: bigint[];
  blockNumber: bigint;
  /** Block whose header carries `stateRoot` — the block to anchor (see anchoredRoot). */
  anchorBlockNumber: bigint;
  /** BalanceClaimHints fields AFTER the signature (capsule slot 1) — here the
   * account is the *token contract*, not an EOA. */
  accountFields: Fr[];
  /** TokenStorageHints fields (capsule slot 5). */
  storageFields: Fr[];
  /** Token-contract account-proof path nodes (81 fields each), for per-index capsules. */
  accountNodes: Fr[][];
  /** balanceOf storage-proof path nodes (81 fields each), for per-index capsules. */
  storageNodes: Fr[][];
  /** The planted balance, for labels/assertions. */
  balance: bigint;
}

/**
 * Fetch + encode an ERC-20/721 balance proof: `balanceOf[holder] >= threshold`
 * at `balanceOf` mapping slot `mappingSlot`. Read-only — works against any real
 * token (our Sepolia TestToken/TestNFT at slot 0, or a mainnet token if you know
 * its slot). `blockNumber` pins the proof to the block that will be anchored
 * (the state root is always proven by opening that block's header).
 */
export async function buildTokenProof(
  rpcUrl: string,
  token: `0x${string}`,
  holder: `0x${string}`,
  mappingSlot: bigint,
  threshold: bigint,
  opts: { blockNumber?: bigint } = {},
): Promise<TokenBalanceProofData> {
  // Solidity mapping(address=>uint) at `mappingSlot`:
  //   slot = keccak(pad32(holder) ‖ pad32(mappingSlot))
  const slotKey = keccak256(concatHex([pad(holder), pad(toHex(mappingSlot))]));

  const client = createPublicClient({ transport: http(rpcUrl) });
  const block = await client.getBlock(
    opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {},
  );
  const proof = await client.getProof({
    address: token,
    storageKeys: [slotKey],
    blockNumber: block.number,
  });

  const acctPathLen = proof.accountProof.length - 1;
  const storagePathLen = proof.storageProof[0].proof.length - 1;
  if (acctPathLen > MAX_ACCOUNT_PROOF_LENGTH || storagePathLen > MAX_STORAGE_PROOF_LENGTH) {
    throw new Error(`Token proof too deep: acct ${acctPathLen}, storage ${storagePathLen}`);
  }

  const { stateRoot, anchorBlockNumber } = await anchoredRoot(
    proof.accountProof[0],
    block,
    () => client.getBlock({ blockNumber: block.number + 1n }),
  );
  const balanceVal = toBytesAndLen(BigInt(proof.storageProof[0].value));

  const toFr = (arr: (bigint | number | boolean)[]) =>
    arr.map((f) => new Fr(typeof f === "boolean" ? (f ? 1n : 0n) : BigInt(f)));

  // BalanceClaimHints tail (slot 1, after the signature): state_root, token
  // account, node count.
  const accountCapsule: (bigint | number | boolean)[] = [
    ...stateRoot,
    ...accountFields(proof, token),
    acctPathLen,
  ];
  // TokenStorageHints (slot 5): balance slot, node count, mapping slot, threshold.
  const storageCapsule: (bigint | number | boolean)[] = [
    ...padTo(balanceVal.bytes, 32),
    balanceVal.length,
    storagePathLen,
    mappingSlot,
    threshold,
  ];

  return {
    stateRoot,
    blockNumber: block.number,
    anchorBlockNumber,
    accountFields: toFr(accountCapsule),
    storageFields: toFr(storageCapsule),
    accountNodes: parseNodes(proof.accountProof),
    storageNodes: parseNodes(proof.storageProof[0].proof),
    balance: BigInt(proof.storageProof[0].value),
  };
}

/**
 * Test-only: plant `balanceOf[holder] = amount` (+ filler balances so the trie
 * branches) on a mock token on anvil, then delegate to {@link buildTokenProof}.
 * On real networks the token already holds the balance, so the browser calls
 * `buildTokenProof` directly.
 */
export async function fetchTokenBalanceProof(
  rpcUrl: string,
  token: `0x${string}`,
  holder: `0x${string}`,
  mappingSlot: bigint,
  amount: bigint,
  threshold: bigint,
  opts: { blockNumber?: bigint } = {},
): Promise<TokenBalanceProofData> {
  const slotKey = keccak256(concatHex([pad(holder), pad(toHex(mappingSlot))]));
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await res.json()) as { result?: unknown; error?: { message: string } };
  };
  await rpc("anvil_setStorageAt", [token, slotKey, pad(toHex(amount))]);
  for (let i = 1; i <= 12; i++) {
    const filler = pad(`0x${i.toString(16).padStart(40, "0")}`);
    const dummyKey = keccak256(concatHex([filler, pad(toHex(mappingSlot))]));
    await rpc("anvil_setStorageAt", [token, dummyKey, pad(toHex(BigInt(1_000 + i)))]);
  }
  await rpc("anvil_setNonce", [token, "0x1"]);
  await rpc("anvil_mine", [1]);
  return buildTokenProof(rpcUrl, token, holder, mappingSlot, threshold, opts);
}
