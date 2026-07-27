/**
 * Browser-side top-up: bridge Fee Juice from L1 into the Voice contract and
 * mint dB for it (Voice.topup — the tx pays for itself out of the claimed
 * juice, so it works with an empty dB balance AND an empty reserve).
 *
 * Two ways to sign the L1 side:
 *   - local: the well-known anvil dev key (it's a public test key; no wallet
 *     dance needed for the dev loop) + the faucet handler mints the FJ. This
 *     path uses `L1FeeJuicePortalManager` (from @aztec/aztec.js), which is
 *     fine for a raw-key signer.
 *   - real networks: an EIP-6963 wallet. `L1FeeJuicePortalManager` can't be
 *     used here — it signs via `L1TxUtils`, which always calls
 *     `walletClient.signTransaction` (`eth_signTransaction`) and broadcasts
 *     the raw tx itself; browser wallets (MetaMask et al.) don't implement
 *     `eth_signTransaction`, only `eth_sendTransaction`. So this branch
 *     drives the same mint/approve/depositToAztecPublic sequence directly
 *     via `walletClient.writeContract` (`eth_sendTransaction`), mirroring
 *     aztec-kit's apps/bridge.
 */
import { createWalletClient, custom, defineChain, http, parseEventLogs, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AztecNode } from "@aztec/aztec.js/node";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { L1FeeJuicePortalManager } from "@aztec/aztec.js/ethereum";
import { isL1ToL2MessageReady } from "@aztec/aztec.js/messaging";
import { createAztecNodeDebugClient } from "@aztec/stdlib/interfaces/client";
import { createLogger } from "@aztec/foundation/log";
import { Fr } from "@aztec/aztec.js/fields";
import { computeSecretHash } from "@aztec/stdlib/hash";
import { FeeJuicePortalAbi } from "@aztec/l1-artifacts/FeeJuicePortalAbi";
import { TestERC20Abi } from "@aztec/l1-artifacts/TestERC20Abi";
import { FeeAssetHandlerAbi } from "@aztec/l1-artifacts/FeeAssetHandlerAbi";

import type { Deployment } from "./deployment.ts";
import type { Eip1193Provider } from "./eth_claim.ts";

/**
 * Anvil's account #1 key — public dev material, local networks only. Mirrors
 * `LOCAL_L1_FUNDER_KEY` in scripts/networks.ts, and for the same reason:
 * account #0 is the local network's own sequencer publisher / validator, so
 * signing from it makes our bridge txs race the node's block publications for
 * nonces and anvil rejects the loser with "nonce too low".
 */
const ANVIL_DEV_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

/** Faucet mints to attempt when the L1 signer is short (see the call site). */
const MAX_FAUCET_MINTS = 3;

/** How much talking one fixed top-up buys (see `fixedTopup`). */
export const TOPUP_POSTS = 100n;

/**
 * The fixed top-up size on real networks, priced in posts rather than in FJ or
 * dB: `TOPUP_POSTS` posts' worth at the deployed config. At testnet's numbers
 * (post_price 10, wei_per_db 1e15) that's 1,000 dB for 1 FJ.
 *
 * Why fixed rather than user-chosen: the L1 faucet mints an indivisible 1000 FJ
 * per call, so the only real choice is how much of that slug to bridge, and every
 * answer under it behaves identically. A dB box there buys nothing and invites an
 * order-of-magnitude typo into a wallet-signed L1 tx. The first top-up mints once;
 * the leftover funds later ones with no L1 mint at all. Local keeps the free-form
 * box — the dev loop wants exact amounts.
 *
 * Deriving from `post_price × wei_per_db` (rather than pinning a wei constant)
 * keeps this honest if the dB:FJ ratio is ever re-tuned: a hard-coded 1 FJ would
 * silently become 1 dB — not even one post — at a 1:1 ratio. It does assume the
 * result fits inside the faucet's slug; if it ever doesn't, the bridge below
 * fails with the exact shortfall rather than quietly bridging less.
 */
export function fixedTopup(
  postPrice: bigint,
  weiPerDb: bigint,
): { db: bigint; wei: bigint } {
  const db = TOPUP_POSTS * postPrice;
  return { db, wei: db * weiPerDb };
}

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
  if (deployment.network === "local") {
    return bridgeWithPortalManager(deployment, node, voice, amountWei);
  }
  if (!ethProvider) throw new Error("Connect an Ethereum wallet to top up");
  return bridgeWithWallet(deployment, node, voice, amountWei, ethProvider);
}

/** Local-only: signs with the well-known anvil dev key via `L1FeeJuicePortalManager`
 *  (raw-key signing is fine here — no browser wallet involved). */
async function bridgeWithPortalManager(
  deployment: Deployment,
  node: AztecNode,
  voice: AztecAddress,
  amountWei: bigint,
): Promise<BridgedDeposit> {
  const client = createWalletClient({
    account: privateKeyToAccount(ANVIL_DEV_KEY),
    chain: l1Chain(deployment),
    transport: http(deployment.ethRpcUrl),
  }).extend(publicActions);

  const portal = await L1FeeJuicePortalManager.new(node, client as never, createLogger("voice:topup"));
  const tokenManager = portal.getTokenManager();
  const hasFaucet = tokenManager.handlerAddress !== undefined;

  // Top the signer up to `amountWei` FIRST, then bridge exactly what was asked
  // for. Minting has to be its own step: `bridgeTokensPublic(to, amount, mint)`
  // asserts `amount === handler.mintAmount()` whenever `mint` is true, so the
  // one call cannot both mint and bridge a user-chosen amount — asking it to
  // would either throw or (passing `undefined`) quietly bridge the faucet's
  // whole mintAmount instead of the requested top-up.
  let l1Balance = await tokenManager.getL1TokenBalance(client.account.address);
  if (hasFaucet) {
    // The faucet mints a fixed slug per call, so a large top-up may need
    // several. Bounded so a handler that mints nothing can't spin forever.
    for (let i = 0; i < 10 && l1Balance < amountWei; i++) {
      await tokenManager.mint(client.account.address);
      const next = await tokenManager.getL1TokenBalance(client.account.address);
      if (next === l1Balance) break;
      l1Balance = next;
    }
  }
  if (l1Balance < amountWei) {
    throw new Error(
      `L1 signer ${client.account.address} holds ${l1Balance} Fee Juice, short of the ` +
        `${amountWei} needed to top up${hasFaucet ? " (faucet did not cover it)" : " and no faucet is available"}.`,
    );
  }

  const claim = await portal.bridgeTokensPublic(voice, amountWei, false);
  return {
    claimAmount: claim.claimAmount,
    claimSecret: claim.claimSecret,
    messageLeafIndex: claim.messageLeafIndex,
    messageHash: Fr.fromString(claim.messageHash),
  };
}

/**
 * Real networks: drives the same mint/approve/depositToAztecPublic sequence
 * `L1FeeJuicePortalManager.bridgeTokensPublic` runs, but via
 * `walletClient.writeContract` (`eth_sendTransaction`) instead of
 * `L1TxUtils` (`eth_signTransaction` + raw broadcast) — the former is what
 * browser wallets actually support.
 */
async function bridgeWithWallet(
  deployment: Deployment,
  node: AztecNode,
  voice: AztecAddress,
  amountWei: bigint,
  ethProvider: Eip1193Provider,
): Promise<BridgedDeposit> {
  const chain = l1Chain(deployment);
  const accounts = (await ethProvider.request({ method: "eth_requestAccounts" })) as `0x${string}`[];
  const account = accounts[0];
  const walletClient = createWalletClient({ chain, transport: custom(ethProvider as never) });
  const publicClient = createWalletClient({ chain, transport: custom(ethProvider as never) }).extend(
    publicActions,
  );

  const {
    l1ContractAddresses: { feeJuiceAddress, feeJuicePortalAddress, feeAssetHandlerAddress },
  } = await node.getNodeInfo();
  if (feeJuiceAddress.isZero() || feeJuicePortalAddress.isZero()) {
    throw new Error("Fee Juice portal not deployed on L1");
  }
  const feeJuice = feeJuiceAddress.toString() as `0x${string}`;
  const feeJuicePortal = feeJuicePortalAddress.toString() as `0x${string}`;
  const handler =
    feeAssetHandlerAddress && !feeAssetHandlerAddress.isZero()
      ? (feeAssetHandlerAddress.toString() as `0x${string}`)
      : undefined;

  const feeJuiceBalance = () =>
    publicClient.readContract({
      address: feeJuice,
      abi: TestERC20Abi,
      functionName: "balanceOf",
      args: [account],
    });

  // Top the signer up to `amountWei` FIRST, then bridge EXACTLY that — the same
  // shape as the local path, and for the same reason. The faucet handler mints a
  // fixed slug per call (1000 FJ on testnet), so bridging its mint wholesale is
  // what made "top up 50 dB" mint 1,000,000 dB instead: 1000 FJ / wei_per_db
  // (1e15) = 1e6. Whatever the mint leaves over stays on the user's L1 address
  // and funds later top-ups with no further mint tx.
  let l1Balance = await feeJuiceBalance();
  if (l1Balance < amountWei && handler !== undefined) {
    // Each mint is a wallet-signed L1 tx, and one already covers ~1e6 dB, so a
    // second is only ever needed for an absurd top-up: bound it tightly rather
    // than walk the user through a pile of signatures.
    for (let i = 0; i < MAX_FAUCET_MINTS && l1Balance < amountWei; i++) {
      const mintHash = await walletClient.writeContract({
        address: handler,
        abi: FeeAssetHandlerAbi,
        functionName: "mint",
        args: [account],
        account,
        chain,
      });
      await publicClient.waitForTransactionReceipt({ hash: mintHash });
      const next = await feeJuiceBalance();
      if (next === l1Balance) break; // handler minted nothing — don't spin
      l1Balance = next;
    }
  }
  if (l1Balance < amountWei) {
    throw new Error(
      `${account} holds ${l1Balance} Fee Juice, short of the ${amountWei} needed to top up` +
        `${handler !== undefined ? " (faucet did not cover it)" : " and no faucet is available on this network"}.`,
    );
  }

  const approveHash = await walletClient.writeContract({
    address: feeJuice,
    abi: TestERC20Abi,
    functionName: "approve",
    args: [feeJuicePortal, amountWei],
    account,
    chain,
  });
  await publicClient.waitForTransactionReceipt({ hash: approveHash });

  const claimSecret = Fr.random();
  const claimSecretHash = await computeSecretHash(claimSecret);
  const depositHash = await walletClient.writeContract({
    address: feeJuicePortal,
    abi: FeeJuicePortalAbi,
    functionName: "depositToAztecPublic",
    args: [voice.toString() as `0x${string}`, amountWei, claimSecretHash.toString() as `0x${string}`],
    account,
    chain,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: depositHash });

  const [deposited] = parseEventLogs({
    abi: FeeJuicePortalAbi,
    eventName: "DepositToAztecPublic",
    logs: receipt.logs,
  });
  if (!deposited) throw new Error("depositToAztecPublic emitted no DepositToAztecPublic event");

  return {
    claimAmount: amountWei,
    claimSecret,
    messageLeafIndex: deposited.args.index,
    messageHash: Fr.fromString(deposited.args.key),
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
