/**
 * Per-Aztec-network public config.
 *
 * Every value here is PUBLIC (deployed contract addresses, public RPCs), so it
 * lives in the repo instead of being tracked in scattered env vars or gitignored
 * JSON. Scoped to the three Aztec networks; each is explicitly linked to the L1
 * chain it settles on and the RPCs that back it. `deploy.ts` reads this to write
 * the per-network deployment JSON; env vars still override for one-off runs.
 *
 * This is also the single Voice-owned source the deploy framework
 * (`lib/aztec-kit/deploy`) imports for its network parameters ({@link NetworkName},
 * {@link NETWORK_URLS}, {@link L1_DEFAULTS}, {@link resolveL1Funder}, {@link bridgeMode}).
 *
 * L1 backing:
 *   local   → anvil        (chainId 31337)     — mocks planted at deploy time
 *   testnet → Ethereum Sepolia (chainId 11155111)
 *   mainnet → Ethereum mainnet (chainId 1)     — future Voice mainnet deploy
 */

/** The deployable Aztec networks. `mainnet` has config but no Voice deploy yet, so
 * the deploy framework + scripts are typed on this subset, not on {@link VoiceNetwork}. */
export const VALID_NETWORKS = ["local", "testnet"] as const;
export type NetworkName = (typeof VALID_NETWORKS)[number];

/** Aztec networks we hold config for (superset of the deployable {@link NetworkName} —
 * `mainnet` is documented/ready before a mainnet Voice deploy exists). */
export type VoiceNetwork = NetworkName | "mainnet";

export interface L1Backing {
  /** The L1 chain this Aztec network settles on. */
  chainId: number;
  name: string;
  /** Archive RPC for `eth_getProof` + block headers. MUST serve historical state
   * at the anchored block (which lags `latest` by the L1→L2 relay delay) —
   * windowed/non-archive endpoints reject it. */
  proofRpcUrl: string;
  /** RPC for L1 bridging + VoiceAnchor txs (needn't be archive). */
  bridgeRpcUrl: string;
}

export interface VoiceNetworkConfig {
  /** The L1 chain + RPCs backing this Aztec network. */
  l1: L1Backing;
  /** ENS registry the EthStateVerifier binds to. Canonical on mainnet L1; a
   * controllable mock on Sepolia (so ENS-name claims are testable there). */
  ensRegistry: string;
  /** The Aztec token-sale AuctionHook and the storage slot of its
   * `totalPurchased` mapping on this L1 (the slot differs by deployed version:
   * Sepolia hook = slot 3, mainnet hook = slot 2). */
  saleHook: string;
  saleSlot: number;
  /** Controllable Sepolia mock assets for the balance/NFT/ENS claims (public;
   * provisioned by scripts/provision_sepolia.ts). */
  mocks?: {
    erc20?: { address: string; balanceOfSlot: number };
    erc721?: { address: string; balanceOfSlot: number };
    ens?: { registry: string; name: string };
  };
}

/** Canonical ENS registry (same address on Ethereum mainnet + Sepolia). */
const CANONICAL_ENS = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";

export const VOICE_NETWORKS: Record<VoiceNetwork, VoiceNetworkConfig> = {
  local: {
    l1: {
      chainId: 31337,
      name: "anvil",
      proofRpcUrl: "http://localhost:8545",
      bridgeRpcUrl: "http://localhost:8545",
    },
    // Local plants its own mock ENS + tokens at deploy time; canonical is a
    // harmless default the local flows override.
    ensRegistry: CANONICAL_ENS,
    saleHook: "0x009093443BbEcC0b981De69fAC5947e91713C9Ed",
    saleSlot: 3,
  },
  testnet: {
    l1: {
      chainId: 11155111,
      name: "sepolia",
      // Free EF-run Sepolia archive (serves account+storage proofs at any block).
      proofRpcUrl: "https://rpc.sepolia.ethpandaops.io",
      bridgeRpcUrl: "https://sepolia.drpc.org",
    },
    // Controllable mock ENS registry (holds voicetest.eth) — canonical ENS names
    // can't be minted on demand for testing.
    ensRegistry: "0x55e93751ce3f24c41c17c9a81c2e20fa623c9b48",
    // The Sepolia GenesisSequencerSale AuctionHook (this version stores
    // totalPurchased at slot 3); auction 0xe57c429d…, hook found via a bid tx.
    saleHook: "0x009093443BbEcC0b981De69fAC5947e91713C9Ed",
    saleSlot: 3,
    mocks: {
      erc20: {
        address: "0xe3e67f5854db5348e3b0e4dc5a23d4f1face7421",
        balanceOfSlot: 0,
      },
      erc721: {
        address: "0x32d3aad44a442d70b879f75f1a48003723d31a30",
        balanceOfSlot: 0,
      },
      ens: {
        registry: "0x55e93751ce3f24c41c17c9a81c2e20fa623c9b48",
        name: "voicetest.eth",
      },
    },
  },
  mainnet: {
    l1: {
      chainId: 1,
      name: "ethereum",
      // TODO: point at a mainnet ARCHIVE RPC before a mainnet Voice deploy —
      // proofs open an anchored (lagging) block, so this must serve historical
      // state. publicnode is fine for reads but not archive.
      proofRpcUrl: "https://ethereum-rpc.publicnode.com",
      bridgeRpcUrl: "https://ethereum-rpc.publicnode.com",
    },
    ensRegistry: CANONICAL_ENS,
    // The mainnet ignition AuctionHook (totalPurchased at slot 2); auction
    // 0x608c4e79…, validated against real participants.
    saleHook: "0x2DD6e0E331DE9743635590F6c8BC5038374CAc9D",
    saleSlot: 2,
  },
};

/**
 * Resolve the config for `network`, applying env overrides (config is the
 * default; env wins for one-off runs — SALE_HOOK, SALE_SLOT, ENS_REGISTRY,
 * ETH_RPC_URL, L1_RPC_URL).
 */
export function voiceNetwork(network: VoiceNetwork): VoiceNetworkConfig {
  const base = VOICE_NETWORKS[network];
  return {
    ...base,
    l1: {
      ...base.l1,
      proofRpcUrl: process.env.ETH_RPC_URL ?? base.l1.proofRpcUrl,
      bridgeRpcUrl: process.env.L1_RPC_URL ?? base.l1.bridgeRpcUrl,
    },
    ensRegistry: process.env.ENS_REGISTRY ?? base.ensRegistry,
    saleHook: process.env.SALE_HOOK ?? base.saleHook,
    saleSlot: process.env.SALE_SLOT
      ? Number(process.env.SALE_SLOT)
      : base.saleSlot,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Deploy + bridging network parameters.
//
// Consumed by the deploy scripts and imported by the deploy framework
// (`lib/aztec-kit/deploy/*`) as its single Voice-owned config file — so the
// framework stays otherwise network-agnostic. Statics (no env override) to match
// the framework's expectations; per-run overrides go through `voiceNetwork`.
// ─────────────────────────────────────────────────────────────────────

/** Aztec node JSON-RPC URL per deployable network. */
export const NETWORK_URLS: Record<NetworkName, string> = {
  local: "http://localhost:8080",
  testnet: "https://v5.testnet.rpc2.aztec-labs.com",
};

/** L1 RPC + chain id per deployable network. Single source: {@link VOICE_NETWORKS}'s L1 backing. */
export const L1_DEFAULTS: Record<
  NetworkName,
  { l1RpcUrl: string; l1ChainId: number }
> = {
  local: {
    l1RpcUrl: VOICE_NETWORKS.local.l1.bridgeRpcUrl,
    l1ChainId: VOICE_NETWORKS.local.l1.chainId,
  },
  testnet: {
    l1RpcUrl: VOICE_NETWORKS.testnet.l1.bridgeRpcUrl,
    l1ChainId: VOICE_NETWORKS.testnet.l1.chainId,
  },
};

/**
 * Anvil's SECOND pre-funded dev key — used only for the local network.
 * Published and non-secret; lets CI + dev loops work with zero configuration.
 *
 * Deliberately not the *first* key (0xf39Fd6…, index 0 of anvil's default
 * "test test test … junk" mnemonic): the Aztec local network hands that exact
 * account to its sequencer publisher, its validator, AND the L1 contract
 * deploy (see `createLocalNetwork` — all three derive index 0 of
 * `DefaultMnemonic`). The automine sequencer publishes an L1 tx per L2 block,
 * so sharing the account means our anchor/bridge writes and the node's
 * publications interleave on one nonce sequence and anvil rejects the loser
 * with "nonce too low". `withL1Lock` cannot fix that — it only serializes the
 * writes on *our* side of the process, and the node's publisher is not behind
 * it. Signing from index 1 (also pre-funded with 10000 ETH) gives our writes a
 * nonce sequence nobody else touches, which is what makes the lock sufficient.
 */
export const LOCAL_L1_FUNDER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

/**
 * Picks the L1 funder key for the target network. `bridgeFeeJuice` itself
 * decides whether to mint via the faucet based on the signer's FJ balance —
 * this helper just chooses which key signs the tx.
 *
 *   L1_FUNDER_KEY env set     → use it.
 *   local network, env unset  → anvil's second dev key (has ETH for gas, and
 *                               is not the node's own publisher account — see
 *                               {@link LOCAL_L1_FUNDER_KEY}).
 *   remote network, env unset → undefined (bridgeFeeJuice generates a random key).
 */
export function resolveL1Funder(
  network: NetworkName,
): `0x${string}` | undefined {
  const env = process.env.L1_FUNDER_KEY as `0x${string}` | undefined;
  if (env) return env;
  if (network === "local") return LOCAL_L1_FUNDER_KEY as `0x${string}`;
  return undefined;
}

/**
 * `local` can cheat-warp L1+L2 time to force the L1→L2 message through;
 * every other network just polls for inclusion.
 */
export function bridgeMode(network: NetworkName): "warp" | "poll" {
  return network === "local" ? "warp" : "poll";
}
