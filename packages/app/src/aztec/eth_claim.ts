/**
 * Browser-side Ethereum claim pipeline: EIP-6963 wallet discovery, the
 * personal_sign account binding shared by every ETH claim, and the proof
 * material for balance claims (eth_getProof + block header against the
 * trustless VoiceAnchor blockhash).
 */
import { Fr } from "@aztec/aztec.js/fields";
import { hashMessage, recoverPublicKey } from "viem";
import type { Hex } from "viem";

import {
  fetchAccountProof,
  fetchHeaderRlp,
  headerCapsuleFields,
} from "../../../../scripts/eth_state_proof.ts";

export type EthClaimPhase = "wallet" | "sign" | "proof" | "send";

/** Minimal EIP-1193 surface we use. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface DiscoveredWallet {
  name: string;
  icon: string;
  rdns: string;
  provider: Eip1193Provider;
}

/** EIP-6963 discovery: collect providers announced within `waitMs`. */
export function discoverEthWallets(waitMs = 400): Promise<DiscoveredWallet[]> {
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredWallet>();
    const onAnnounce = (event: Event) => {
      const { detail } = event as CustomEvent<{
        info: { name: string; icon: string; rdns: string };
        provider: Eip1193Provider;
      }>;
      found.set(detail.info.rdns, { ...detail.info, provider: detail.provider });
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      resolve([...found.values()]);
    }, waitMs);
  });
}

function hexToByteFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  }
  return out;
}

export interface EthBinding {
  /** The signer's checksum-less address as a hex string. */
  address: Hex;
  /** The address as a field (EthVerifier's claim_value / unique_id). */
  addressField: Fr;
  /** pubkey_x(32) ‖ pubkey_y(32) ‖ sig r‖s(64), one byte per field. */
  signatureFields: Fr[];
}

/**
 * personal_sign the "Voice binds 0x<aztec account>" message — the ownership
 * binding every ETH claim starts from (EthVerifier / EthStateVerifier).
 */
export async function signBinding(
  provider: Eip1193Provider,
  aztecAccount: string,
): Promise<EthBinding> {
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as Hex[];
  const address = accounts[0];
  if (!address) throw new Error("The wallet returned no accounts");

  const message = `Voice binds ${aztecAccount}`;
  const signature = (await provider.request({
    method: "personal_sign",
    params: [("0x" + Buffer.from(message, "utf8").toString("hex")) as Hex, address],
  })) as Hex;
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });

  return {
    address,
    addressField: new Fr(BigInt(address)),
    signatureFields: [
      ...hexToByteFields(publicKey.slice(4, 68)),
      ...hexToByteFields("0x" + publicKey.slice(68, 132)),
      ...hexToByteFields(signature.slice(0, 130)),
    ],
  };
}

export interface BalanceProofMaterial {
  /** BalanceClaimHints capsule fields (slot 1), signature included. */
  hintFields: Fr[];
  /** HeaderHints capsule fields (slot 4). */
  headerFields: Fr[];
  /** Account-proof path nodes (81 fields each) — the caller builds per-index
   * node capsules from these for the chunked `verify_path_recursively`. */
  accountNodes: Fr[][];
  balanceWei: bigint;
}

/**
 * Builds the anchored-mode balance-claim capsules for `binding.address` at
 * `blockNumber` — which must be a block whose hash is anchored on the
 * verifier (see VoiceClient.latestAnchoredBlock).
 */
export async function buildBalanceProof(
  ethRpcUrl: string,
  binding: EthBinding,
  blockNumber: bigint,
): Promise<BalanceProofMaterial> {
  const proof = await fetchAccountProof(ethRpcUrl, binding.address, {
    anchored: true,
    blockNumber,
  });
  const header = await fetchHeaderRlp(ethRpcUrl, blockNumber);
  return {
    hintFields: [...binding.signatureFields, ...proof.proofFields],
    headerFields: headerCapsuleFields(header.header),
    accountNodes: proof.accountNodes,
    balanceWei: proof.balanceWei,
  };
}
