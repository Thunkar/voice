/**
 * Browser-side top-up: bridge Fee Juice from L1 into the Voice contract and
 * mint dB for it (Voice.topup — the tx pays for itself out of the claimed
 * juice, so it works with an empty dB balance AND an empty reserve).
 *
 * Two ways to sign the L1 side:
 *   - local: the well-known anvil dev key (it's a public test key; no wallet
 *     dance needed for the dev loop) + the faucet handler mints the FJ.
 *   - real networks: an EIP-6963 wallet; the faucet handler mints on testnet,
 *     otherwise the signer's own FJ is transferred.
 */
import { createWalletClient, custom, defineChain, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AztecNode } from "@aztec/aztec.js/node";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { L1FeeJuicePortalManager } from "@aztec/aztec.js/ethereum";
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";
import { createAztecNodeDebugClient } from "@aztec/stdlib/interfaces/client";
import { createLogger } from "@aztec/foundation/log";
import { Fr } from "@aztec/aztec.js/fields";

import type { Deployment } from "./deployment.ts";
import type { Eip1193Provider } from "./eth_claim.ts";

/** Anvil's account #0 key — public dev material, local networks only. */
const ANVIL_DEV_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

export type TopupPhase = "bridge" | "wait" | "mint";

export interface BridgedDeposit {
  claimAmount: bigint;
  claimSecret: Fr;
  messageLeafIndex: bigint;
  messageHash: Fr;
}

function l1Chain(deployment: Deployment) {
  return defineChain({
    id: Number(deployment.chainId),
    name: `voice-l1-${deployment.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [deployment.ethRpcUrl] } },
  });
}

/**
 * Bridge `amountWei` of Fee Juice to the Voice contract on L2. On local the
 * anvil dev key signs; otherwise pass the user's EIP-6963 provider.
 */
export async function bridgeForTopup(
  deployment: Deployment,
  node: AztecNode,
  voice: AztecAddress,
  amountWei: bigint,
  ethProvider?: Eip1193Provider,
): Promise<BridgedDeposit> {
  const chain = l1Chain(deployment);
  let client;
  if (deployment.network === "local") {
    client = createWalletClient({
      account: privateKeyToAccount(ANVIL_DEV_KEY),
      chain,
      transport: http(deployment.ethRpcUrl),
    }).extend(publicActions);
  } else {
    if (!ethProvider) throw new Error("Connect an Ethereum wallet to top up");
    const accounts = (await ethProvider.request({ method: "eth_requestAccounts" })) as `0x${string}`[];
    client = createWalletClient({
      account: accounts[0],
      chain,
      transport: custom(ethProvider as never),
    }).extend(publicActions);
  }

  const portal = await L1FeeJuicePortalManager.new(
    node,
    client as never,
    createLogger("voice:topup"),
  );
  // Mint from the faucet when the signer holds no FJ (local + testnet both
  // run a handler); otherwise bridge the signer's own balance.
  const tokenManager = portal.getTokenManager();
  const hasFaucet = tokenManager.handlerAddress !== undefined;
  const l1Balance = await tokenManager.getL1TokenBalance(client.account.address);
  const mint = hasFaucet && l1Balance < amountWei;
  const claim = await portal.bridgeTokensPublic(voice, mint ? undefined : amountWei, mint);
  return {
    claimAmount: claim.claimAmount,
    claimSecret: claim.claimSecret,
    messageLeafIndex: claim.messageLeafIndex,
    messageHash: Fr.fromString(claim.messageHash),
  };
}

/**
 * Wait until the bridged deposit is consumable on L2. On local networks the
 * node's debug RPC warps L2 time (the sequencer only progresses on activity);
 * elsewhere we just poll — testnet messages take a few minutes.
 */
export async function waitForDeposit(
  deployment: Deployment,
  node: AztecNode,
  messageHash: Fr,
  timeoutMs = 10 * 60_000,
): Promise<void> {
  const debug =
    deployment.network === "local" ? createAztecNodeDebugClient(deployment.nodeUrl) : null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isL1ToL2MessageReady(node, messageHash)) return;
    if (debug) {
      await debug.warpL2TimeAtLeastBy(36).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, debug ? 1_000 : 5_000));
  }
  throw new Error("The bridged deposit never became claimable — try reloading");
}
