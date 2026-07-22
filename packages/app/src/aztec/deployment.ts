/**
 * Loads the deployment written by `npm run deploy` (src/deployments/<network>.json).
 * Returns null when nothing has been deployed yet, so the UI can show a hint
 * instead of crashing the build on a missing import.
 */

export interface DeploymentConfig {
  post_price: string;
  reply_price: string;
  upvote_price: string;
  author_share_bps: string;
  register_grant: string;
  wei_per_db: string;
}

export interface OidcProvider {
  authUrl: string;
  jwksUrl: string;
  clientId: string;
}

export type OidcProviderName = "google" | "microsoft";

/** Which browser proof circuit an oidc claim runs (mirrors CLAIM_REGISTRY). */
export type OidcCircuit = "org_jwt" | "org_jwt_ms";

export type ClaimKind =
  | "mock"
  | "oidc"
  | "eth-address"
  | "eth-balance"
  | "ens"
  | "erc20"
  | "erc721"
  | "ssh"
  | "ssh-ed25519"
  | "ssh-rsa"
  | "sale"
  | "zkpassport"
  | "supporter";

export interface ClaimInfo {
  /** Claim type id as a decimal string (registry lives in scripts/deploy.ts). */
  type: string;
  name: string;
  reward: string;
  kind: ClaimKind;
  provider?: OidcProviderName;
  /** For oidc claims: the proof circuit to run in the browser. */
  circuit?: OidcCircuit;
  /** For zkpassport claims: which passport query drives it. */
  query?: ZkPassportQuery;
}

export type ZkPassportQuery = "age" | "nationality";

export interface Deployment {
  network: string;
  nodeUrl: string;
  chainId: string;
  rollupVersion: string;
  /** Universal account salt (admin account re-derivation). */
  salt: string;
  contractAddress: string;
  verifiers: Record<OidcProviderName, string> & {
    ethAddress: string;
    ethState: string;
    ssh: string;
    sshEd25519: string;
    sshRsa: string;
    /** Present once the deploy wires the zkPassport verifier. */
    zkpassport?: string;
  };
  /** zkPassport SDK config for the country/age claims (present when wired). */
  zkPassport?: {
    /** Dashboard-registered domain (allowed origin). */
    domain: string;
    /** Dashboard project id. */
    projectID?: string;
    /** Nullifier scope — must match what the verifier pins. */
    scope: string;
    /** true = ZKR mock passports (non-mainnet), false = real passports. */
    devMode: boolean;
  };
  /** L1 VoiceAnchor address (trustless state anchor), if bound. */
  ethAnchor: string | null;
  /** ENS registry the EthStateVerifier is bound to (mock on testnet). */
  ensRegistry: string;
  /** Aztec token-sale AuctionHook + its `totalPurchased` slot (chain-dependent:
   * Sepolia hook slot 3, mainnet hook slot 2). Proven for the sale-participant
   * claim; the same `ethRpcUrl` serves the proof when the hook is on that L1. */
  saleHook: string;
  saleSlot: string;
  /** An Ethereum RPC for eth_getProof / headers (the rollup's L1). */
  ethRpcUrl: string;
  config: DeploymentConfig;
  claims: ClaimInfo[];
  oidc: Record<OidcProviderName, OidcProvider>;
}

const files = import.meta.glob<Deployment>("../deployments/*.json", {
  eager: true,
  import: "default",
});

function isCurrent(d: Deployment | undefined): d is Deployment {
  return (
    !!d &&
    typeof d.contractAddress === "string" &&
    !!d.verifiers &&
    typeof d.verifiers.google === "string" &&
    Array.isArray(d.claims) &&
    !!d.oidc?.google &&
    !!d.config &&
    typeof d.config.post_price === "string"
  );
}

/** All current deployments (one per `src/deployments/<network>.json`), local first. */
export function loadDeployments(): Deployment[] {
  return Object.entries(files)
    .filter(([, d]) => {
      if (isCurrent(d)) return true;
      console.warn("Ignoring an outdated deployment file. Re-run `npm run deploy`.");
      return false;
    })
    .map(([, d]) => d)
    .sort((a, b) =>
      a.network === "local" ? -1 : b.network === "local" ? 1 : a.network.localeCompare(b.network),
    );
}

/** The default deployment (local if present, else the first available). */
export function loadDeployment(): Deployment | null {
  return loadDeployments()[0] ?? null;
}

/** True when registration is claim-gated (real networks: no signup faucet). */
export function isClaimGated(d: Deployment): boolean {
  return BigInt(d.config.register_grant) === 0n;
}
