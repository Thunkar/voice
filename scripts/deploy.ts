/**
 * Deploy Voice with the declarative deploy framework (lib/aztec-kit/deploy).
 *
 *   npm run deploy            # local   (SponsoredFPC pays the deploy; Voice reserve
 *                             #          funded by bridging from the local anvil)
 *   npm run deploy:testnet    # testnet (deployer pays from its own Fee Juice; set
 *                             #          L1_FUNDER_KEY to a funded Sepolia key)
 *
 * Voice is its own FPC: after publishing, the `fundVoice` step bridges Fee Juice
 * to the contract so it can sponsor user txs. Idempotent — re-running only does
 * what's missing.
 *
 * Env:
 *   VOICE_ADMIN_SECRET — deployer/admin account secret (generated + echoed if unset)
 *   VOICE_SECRET       — the contract's key secret (address depends on it; default fixed dev value)
 *   SALT               — universal salt (default 0) for reproducible addresses
 *
 * Run with Node 24 native TS: `node scripts/deploy.ts --network <local|testnet>`.
 * Config is read from the environment / a repo-root `.env` (see `.env.example`).
 */
import "./env.ts";
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { Fr } from "@aztec/foundation/curves/bn254";
import { FeeJuiceContract } from "@aztec/aztec.js/protocol";
import { getPublicEvents } from "@aztec/aztec.js/events";
import { EthAddress } from "@aztec/aztec.js/addresses";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import type { EmbeddedWallet } from "@aztec/wallets/embedded";

import { VoiceContract } from "../packages/contracts/artifacts/Voice.ts";
import { OrgVerifierContract } from "../packages/contracts/artifacts/OrgVerifier.ts";
import { EthVerifierContract } from "../packages/contracts/artifacts/EthVerifier.ts";
import { EthStateVerifierContract } from "../packages/contracts/artifacts/EthStateVerifier.ts";
import { SshVerifierContract } from "../packages/contracts/artifacts/SshVerifier.ts";
import { SshEd25519VerifierContract } from "../packages/contracts/artifacts/SshEd25519Verifier.ts";
import { SshRsaVerifierContract } from "../packages/contracts/artifacts/SshRsaVerifier.ts";
import { ZkPassportVerifierContract } from "../packages/contracts/artifacts/ZkPassportVerifier.ts";
import { getOrgCircuitVkHash, jwksKeyHashes } from "./org_proof.ts";
import {
  getZkPassportVkHash,
  getZkPassportScopes,
  getZkPassportRoots,
  ZKPASSPORT_ROOT_REGISTRY,
} from "./zkpassport_proof.ts";
import { stubKeyHash } from "./oidc_stub_key.ts";
import { deployVoiceAnchor, anchorBlock, deployRegistryAnchor, deployMockRootRegistry, anchorRoots } from "./anchor.ts";
import { createAztecNodeClient } from "@aztec/aztec.js/node";
import { runDeployment } from "../lib/aztec-kit/deploy/index.ts";
import type { Ctx, FeePolicy } from "../lib/aztec-kit/deploy/index.ts";
import { bridge } from "../lib/aztec-kit/bridging/index.ts";
import { waitForL1ToL2Message } from "../lib/aztec-kit/bridging/utils.ts";
import { parseNetwork } from "./cli.ts";
import { loadOrCreateSecret, getSalt } from "./admin.ts";
import {
  voiceNetwork,
  NETWORK_URLS,
  resolveL1Funder,
  bridgeMode,
  type NetworkName,
} from "./networks.ts";

/** Address resolver passed to step callbacks. */
type Resolve = { account: (alias: string) => AztecAddress };

/**
 * `Ctx` typed with our concrete contract aliases, so `ctx.instance("voice")` &c.
 * resolve to the right bound contract. Callbacks built dynamically (via
 * `Object.fromEntries`) can't infer this from the step literal, so they annotate
 * it explicitly. (`ContractAlias<Steps>` is `never` — the default `Ctx` rejects
 * every alias.)
 */
type DeployCtx = Ctx<{
  voice: { kind: "contract"; contract: typeof VoiceContract };
  orgVerifier: { kind: "contract"; contract: typeof OrgVerifierContract };
  msOrgVerifier: { kind: "contract"; contract: typeof OrgVerifierContract };
  ethStateVerifier: { kind: "contract"; contract: typeof EthStateVerifierContract };
  zkPassportVerifier: { kind: "contract"; contract: typeof ZkPassportVerifierContract };
}>;

/**
 * Economics — see PLAN.md §6. Field names match the Noir Config struct.
 * `register_grant` is the sybil gate (review H3): a faucet grant on local
 * networks, **0 everywhere else** — the contract then rejects plain `register`
 * and `register_with_claim` (claim reward = signup grant) is the only door in.
 */
export function voiceConfig(network: NetworkName) {
  return {
    post_price: 10n,
    reply_price: 5n,
    upvote_price: 2n,
    author_share_bps: 7500n,
    register_grant: network === "local" ? 100n : 0n,
    wei_per_db: 10n ** 15n, // 1 dB per 0.001 FJ on top-up
  };
}

const ONE_FEE_JUICE = 10n ** 18n;
const RESERVE_FUND_AMOUNT = 1000n * ONE_FEE_JUICE;
/** Fixed dev secret for the contract's keys; override with VOICE_SECRET for real nets. */
const DEFAULT_VOICE_SECRET = "0x0000000000000000000000000000000000000000000000000000000d3c1be1";

/** L1 key for anchor txs — the local funder, or L1_FUNDER_KEY on real nets. */
function requireL1Funder(network: NetworkName): `0x${string}` {
  const key = resolveL1Funder(network);
  if (!key) throw new Error("L1_FUNDER_KEY must be set to deploy/operate the L1 anchor");
  return key;
}

function feePolicy(network: NetworkName): FeePolicy {
  if (network === "local") return { kind: "sponsored" };
  return {
    kind: "fee-juice",
    threshold: 100n * ONE_FEE_JUICE,
    fundAmount: 1000n * ONE_FEE_JUICE,
    l1FunderKey: process.env.L1_FUNDER_KEY as `0x${string}` | undefined,
    l1RpcUrl: voiceNetwork(network).l1.bridgeRpcUrl,
  };
}

async function voicePublicFeeJuice(
  wallet: EmbeddedWallet,
  voice: AztecAddress,
  from: AztecAddress,
): Promise<bigint> {
  const feeJuice = FeeJuiceContract.at(wallet);
  const { result } = await feeJuice.methods.balance_of_public(voice).simulate({ from });
  return BigInt(result.toString());
}

const ORG_CLAIM_TYPE = 3n;
const ORG_REWARD = 150n;
const ETH_CLAIM_TYPE = 6n;
const ETH_REWARD = 100n;
const MS_ORG_CLAIM_TYPE = 4n;
const MS_ORG_REWARD = 150n;
const BALANCE_CLAIM_TYPE = 7n;
const BALANCE_REWARD = 200n;
const ENS_CLAIM_TYPE = 8n;
const ENS_REWARD = 120n;
// ERC-20 balance (13) and ERC-721 holder (14): the same balanceOf storage
// proof, both served by the EthStateVerifier instance.
const TOKEN_CLAIM_TYPE = 13n;
const TOKEN_REWARD = 90n;
const NFT_CLAIM_TYPE = 14n;
const NFT_REWARD = 110n;
// Aztec token-sale participant (19): a pinned storage proof of the sale
// AuctionHook's `totalPurchased`. The hook + slot are per-network config
// (scripts/networks.ts) — Sepolia hook `0x00909344…` slot 3, mainnet slot 2.
const SALE_CLAIM_TYPE = 19n;
const SALE_REWARD = 120n;
// SSH-key ownership (15): control of an ecdsa-sha2-nistp256 GitHub SSH key.
const SSH_CLAIM_TYPE = 15n;
const SSH_REWARD = 80n;
const SSH_ED25519_CLAIM_TYPE = 16n;
const SSH_ED25519_REWARD = 80n;
const SSH_RSA_CLAIM_TYPE = 18n;
const SSH_RSA_REWARD = 80n;
// zkPassport: nationality (discloses the country) and 18+ (both verified by the
// single ZkPassportVerifier instance; the query picks which).
const ZKP_NATIONALITY_CLAIM_TYPE = 1n;
const ZKP_NATIONALITY_REWARD = 75n;
const ZKP_AGE_CLAIM_TYPE = 2n;
const ZKP_AGE_REWARD = 50n;

/**
 * The single claim-type reference (mirrored in CLAUDE.md). Everything the app
 * needs to render a claim flow: type, reward, and which pipeline drives it.
 * `circuit` tells the browser which proof circuit to run for oidc claims.
 *
 * OIDC is workplace-only: a Google/Microsoft org token reveals the employer
 * *domain* (a real, meaningful fact). The generic "you have an account on
 * platform X" claims (Apple/GitLab/Discord/Twitch/LinkedIn on the account_jwt
 * circuit) were dropped — they revealed no attribute, only weak sybil
 * resistance (see PROGRESS.md). Discord *server* membership would be
 * interesting but isn't in the id_token (needs a zkTLS proof of the guilds
 * API — parked).
 */
export const CLAIM_REGISTRY = [
  { type: ZKP_NATIONALITY_CLAIM_TYPE, name: "Nationality", reward: ZKP_NATIONALITY_REWARD, kind: "zkpassport", query: "nationality" },
  { type: ZKP_AGE_CLAIM_TYPE, name: "18 or older", reward: ZKP_AGE_REWARD, kind: "zkpassport", query: "age" },
  { type: ORG_CLAIM_TYPE, name: "Workplace (Google)", reward: ORG_REWARD, kind: "oidc", provider: "google", circuit: "org_jwt" },
  { type: MS_ORG_CLAIM_TYPE, name: "Workplace (Microsoft 365)", reward: MS_ORG_REWARD, kind: "oidc", provider: "microsoft", circuit: "org_jwt_ms" },
  { type: ETH_CLAIM_TYPE, name: "Ethereum address", reward: ETH_REWARD, kind: "eth-address" },
  { type: BALANCE_CLAIM_TYPE, name: "ETH balance", reward: BALANCE_REWARD, kind: "eth-balance" },
  { type: ENS_CLAIM_TYPE, name: "ENS name", reward: ENS_REWARD, kind: "ens" },
  { type: TOKEN_CLAIM_TYPE, name: "ERC-20 balance", reward: TOKEN_REWARD, kind: "erc20" },
  { type: NFT_CLAIM_TYPE, name: "NFT holder", reward: NFT_REWARD, kind: "erc721" },
  { type: SALE_CLAIM_TYPE, name: "Aztec token sale", reward: SALE_REWARD, kind: "sale" },
  { type: SSH_CLAIM_TYPE, name: "GitHub SSH key", reward: SSH_REWARD, kind: "ssh" },
  { type: SSH_ED25519_CLAIM_TYPE, name: "GitHub SSH key (ed25519)", reward: SSH_ED25519_REWARD, kind: "ssh-ed25519" },
  { type: SSH_RSA_CLAIM_TYPE, name: "GitHub SSH key (RSA)", reward: SSH_RSA_REWARD, kind: "ssh-rsa" },
  // Not verifier-backed: `topup` mints this, accumulating total FJ contributed.
  { type: 17n, name: "Supporter", reward: 0n, kind: "supporter" },
] as const;

/** Per-provider OIDC endpoints. On local, the stub plays every role. */
export function oidcProviders(network: NetworkName) {
  if (network === "local") {
    const stub = {
      authUrl: "http://localhost:8677/authorize",
      jwksUrl: "http://localhost:8677/jwks",
      clientId: "voice-dev",
    };
    return {
      google: { ...stub },
      microsoft: { ...stub },
    } as Record<string, { authUrl: string; jwksUrl: string; clientId: string }>;
  }
  return {
    google: {
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
      clientId: process.env.GOOGLE_CLIENT_ID ?? "",
    },
    microsoft: {
      authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      jwksUrl: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
      clientId: process.env.MS_CLIENT_ID ?? "",
    },
  } as Record<string, { authUrl: string; jwksUrl: string; clientId: string }>;
}

/** Write the deployment JSON the frontend reads. */
async function writeAppDeployment(
  network: NetworkName,
  nodeUrl: string,
  ctx: DeployCtx,
): Promise<void> {
  const { l1ChainId, rollupVersion } = await ctx.node.getNodeInfo();
  const net = voiceNetwork(network);
  // The bound L1 anchor, read back from chain (single source of truth).
  let ethAnchor: string | null = null;
  try {
    const { result } = await ctx
      .instance("ethStateVerifier")
      .methods.get_portal()
      .simulate({ from: ctx.account("admin") });
    ethAnchor = result.toString();
  } catch {
    // portal not bound (shouldn't happen after anchorPortal, but stay honest)
  }
  // The zkPassport verifier is only present when it was wired this deploy.
  let zkpassportAddr: string | undefined;
  try {
    zkpassportAddr = ctx.contract("zkPassportVerifier").toString();
  } catch {
    zkpassportAddr = undefined;
  }
  const deployment = {
    network,
    nodeUrl,
    chainId: l1ChainId.toString(),
    rollupVersion: rollupVersion.toString(),
    /** Universal account/contract salt — the admin dashboard re-derives the
     * admin account from its secret + this salt. */
    salt: getSalt().toString(),
    contractAddress: ctx.contract("voice").toString(),
    verifiers: {
      google: ctx.contract("orgVerifier").toString(),
      microsoft: ctx.contract("msOrgVerifier").toString(),
      ethAddress: ctx.contract("ethVerifier").toString(),
      ethState: ctx.contract("ethStateVerifier").toString(),
      ssh: ctx.contract("sshVerifier").toString(),
      sshEd25519: ctx.contract("sshEd25519Verifier").toString(),
      sshRsa: ctx.contract("sshRsaVerifier").toString(),
      ...(zkpassportAddr ? { zkpassport: zkpassportAddr } : {}),
    },
    /** zkPassport SDK config for the nationality/age claims (present when wired). */
    ...(zkpassportAddr
      ? {
          zkPassport: {
            domain: process.env.ZKP_DOMAIN ?? "voice.local",
            projectID: process.env.ZKP_PROJECT_ID,
            scope: process.env.ZKP_SCOPE ?? "voice",
            // ZKR mock passports on local by default; real passports on testnet.
            // Override with ZKP_DEV_MODE (1 = mock, 0 = real).
            devMode:
              process.env.ZKP_DEV_MODE !== undefined
                ? process.env.ZKP_DEV_MODE !== "0"
                : network === "local",
          },
        }
      : {}),
    /** L1 VoiceAnchor address (trustless state anchor) + an ETH RPC for proofs. */
    ethAnchor,
    /** ENS registry the EthStateVerifier is bound to (mock on Sepolia). The
     * browser reads it to build ENS proofs. From the per-network config. */
    ensRegistry: net.ensRegistry,
    /** Aztec token-sale AuctionHook + its `totalPurchased` storage slot, proven
     * for the sale-participant claim (per-network config: Sepolia hook slot 3,
     * mainnet hook slot 2). */
    saleHook: net.saleHook,
    saleSlot: net.saleSlot.toString(),
    /** Proof RPC — must be an ARCHIVE node (eth_getProof targets the anchored
     * block, which lags `latest`). Per-network config (`l1.proofRpcUrl`). */
    ethRpcUrl: net.l1.proofRpcUrl,
    config: Object.fromEntries(
      Object.entries(voiceConfig(network)).map(([k, v]) => [k, v.toString()]),
    ),
    claims: CLAIM_REGISTRY.filter((c) => !("localOnly" in c && c.localOnly) || network === "local").map(
      (c) => ({
        type: c.type.toString(),
        name: c.name,
        reward: c.reward.toString(),
        kind: c.kind,
        ...("provider" in c ? { provider: c.provider } : {}),
        ...("circuit" in c ? { circuit: c.circuit } : {}),
        ...("query" in c ? { query: c.query } : {}),
      }),
    ),
    oidc: oidcProviders(network),
  };
  const outPath = join(
    import.meta.dirname,
    "..",
    "packages",
    "app",
    "src",
    "deployments",
    `${network}.json`,
  );
  mkdirSync(join(outPath, ".."), { recursive: true });
  writeFileSync(outPath, JSON.stringify(deployment, null, 2));
  console.log(`  wrote           ${outPath}`);
}

/**
 * Idempotently put the L1 RegistryAnchor on chain (and, on local, a
 * MockRootRegistry seeded from the live Sepolia roots so local mirrors real
 * state). The verifier takes the anchor as an *immutable* ctor arg (no admin
 * set_portal), so this runs before the deploy proper; the address is persisted
 * to `scripts/.zkpassport-anchor.<network>.json` so re-runs reuse it and the
 * verifier's deployed address stays stable.
 */
async function ensureRegistryAnchor(
  network: NetworkName,
  net: ReturnType<typeof voiceNetwork>,
  nodeUrl: string,
  registryChainId: number,
  registryRpc: string,
): Promise<string> {
  const stateFile = join(import.meta.dirname, `.zkpassport-anchor.${network}.json`);
  if (existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, "utf8")) as { registryAnchor?: string };
    if (saved.registryAnchor) return saved.registryAnchor;
  }
  const l1 = {
    l1RpcUrl: net.l1.bridgeRpcUrl,
    l1ChainId: net.l1.chainId,
    l1PrivateKey: requireL1Funder(network),
  };
  let rootRegistry: `0x${string}`;
  if (network === "local") {
    // No zkPassport RootRegistry on the local anvil — deploy a mock seeded with
    // the current real roots (so a real-mode proof verifies against local too).
    const { certRoot, circuitRoot } = await getZkPassportRoots(registryChainId, registryRpc);
    rootRegistry = await deployMockRootRegistry({
      ...l1,
      certRoot: certRoot as `0x${string}`,
      circuitRoot: circuitRoot as `0x${string}`,
    });
  } else {
    rootRegistry = ZKPASSPORT_ROOT_REGISTRY as `0x${string}`; // same address on mainnet + Sepolia
  }
  const node = createAztecNodeClient(nodeUrl);
  const registryAnchor = await deployRegistryAnchor({ node, ...l1, rootRegistry: rootRegistry as `0x${string}` });
  mkdirSync(join(stateFile, ".."), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ rootRegistry, registryAnchor }, null, 2));
  console.error(`  zkPassport RegistryAnchor on L1 at ${registryAnchor} (root registry ${rootRegistry})`);
  return registryAnchor;
}

async function main() {
  const network = parseNetwork();
  const nodeUrl = NETWORK_URLS[network];
  // Per-network public config (L1 backing + sale hook + ENS registry + RPCs).
  const net = voiceNetwork(network);
  // Pin the org verifier to the current org_jwt circuit. Attested signing keys:
  // the local OIDC stub's key on local networks, Google's live JWKS elsewhere.
  const orgVkHash = Fr.fromString(await getOrgCircuitVkHash());
  const msOrgVkHash = Fr.fromString(await getOrgCircuitVkHash("org_jwt_ms"));
  // Each verifier instance attests ITS provider's live JWKS keys (review §3);
  // on local the OIDC stub's key plays every provider.
  const providers = oidcProviders(network);
  // Every provider's attested key set. On local the stub's single key plays
  // both; elsewhere each verifier attests its own live JWKS.
  const stubKey = network === "local" ? await stubKeyHash() : null;
  const keysFor = async (jwksUrl: string) =>
    stubKey !== null ? [stubKey] : jwksKeyHashes(jwksUrl);
  const [googleKeys, msKeys] = await Promise.all([
    keysFor(providers.google.jwksUrl),
    keysFor(providers.microsoft.jwksUrl),
  ]);
  console.error(
    `org_jwt vk hash ${orgVkHash.toString()}; attested JWKS keys: ` +
      `google ${googleKeys.length}, microsoft ${msKeys.length}`,
  );
  // The contract's key secret. Fail closed on non-local: the committed dev
  // default must never be used for a public deploy (its address/keys would be
  // predictable). Local dev may fall back for convenience.
  if (process.env.VOICE_SECRET === undefined && network !== "local") {
    throw new Error("VOICE_SECRET must be set for non-local deploys (no committed-default fallback)");
  }
  const voiceSecret =
    process.env.VOICE_SECRET !== undefined
      ? Fr.fromString(process.env.VOICE_SECRET)
      : Fr.fromString(DEFAULT_VOICE_SECRET);
  const adminSecret =
    process.env.VOICE_ADMIN_SECRET === undefined && network === "local"
      ? { secretKey: Fr.fromString("0x0000000000000000000000000000000000000000000000000000000000ad817"), generated: false }
      : loadOrCreateSecret("VOICE_ADMIN_SECRET");
  if (adminSecret.generated) {
    console.log("Generated a deployer secret. Re-export it to reuse this account:");
    console.log(`  export VOICE_ADMIN_SECRET=${adminSecret.secretKey.toString()}`);
  }

  // zkPassport (nationality/age): fully automatic — the vk hash + registry roots
  // resolve from zkPassport's Ethereum RootRegistry (Sepolia for testnet/local,
  // the settlement chain for a mainnet rollup) and the scopes derive from the
  // domain. No proof, no version to pin. Skipped (with a warning) if the registry
  // is unreachable, so an offline local loop still deploys.
  const registryChainId = network === "local" ? 11155111 : net.l1.chainId;
  const registryRpc =
    network === "local"
      ? process.env.ETH_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com"
      : net.l1.proofRpcUrl;
  let zkp:
    | { vkHash: Fr; serviceScope: Fr; serviceSubscope: Fr; registryAnchor: string }
    | null = null;
  try {
    const scopes = getZkPassportScopes(
      process.env.ZKP_DOMAIN ?? "voice.local",
      process.env.ZKP_SCOPE ?? "voice",
    );
    zkp = {
      vkHash: Fr.fromString(await getZkPassportVkHash(registryChainId, registryRpc)),
      serviceScope: Fr.fromString(scopes.serviceScope),
      serviceSubscope: Fr.fromString(scopes.serviceSubscope),
      registryAnchor: await ensureRegistryAnchor(network, net, nodeUrl, registryChainId, registryRpc),
    };
    console.error(
      `zkPassport verifier: vk ${zkp.vkHash.toString()}, scope ${zkp.serviceScope.toString()}`,
    );
  } catch (e) {
    console.error(`Skipping the zkPassport verifier (registry unavailable): ${(e as Error).message}`);
    zkp = null;
  }

  await runDeployment({
    network,
    nodeUrl,
    salt: getSalt(),
    accounts: { admin: { secret: adminSecret.secretKey } },
    fees: feePolicy(network),
    steps: {
      // Voice: the app + FPC + ledger. Published on-chain; carries its own key
      // secret (harmless today, future-proof for contract-owned notes).
      voice: {
        kind: "contract",
        contract: VoiceContract,
        deployer: (resolve) => resolve.account("admin"),
        initializerArgs: (resolve) => [resolve.account("admin"), voiceConfig(network)],
        secret: voiceSecret,
        mode: "publish",
      },
      // (The dev MockVerifier was retired when country/age18 became real
      // zkPassport claims — nothing left to "verify nothing" for.)
      // StealthNote-style workplace verifier, pinned to the org_jwt circuit.
      // This is the first OrgVerifier instance in declaration order, so the
      // runner routes the one-time OrgVerifier class publication through it and
      // orders the other six instances after it (see publisherByClass in
      // deploy/runner.ts). Everything else publishes concurrently — no manual
      // dependsOn needed between publishes.
      orgVerifier: {
        kind: "contract",
        contract: OrgVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        initializerArgs: (resolve) => [resolve.account("admin"), orgVkHash],
        mode: "publish",
      },
      // Attest Google's current JWKS signing keys (init-once per key).
      ...Object.fromEntries(
        googleKeys.map((keyHash, i) => [
          `googleKey_${i}`,
          {
            kind: "action" as const,
            from: (resolve: { account: (a: string) => AztecAddress }) =>
              resolve.account("admin"),
            dependsOn: ["orgVerifier"],
            done: async (ctx: DeployCtx) => {
              try {
                await ctx
                  .instance("orgVerifier")
                  .methods.has_signing_key(keyHash)
                  .simulate({ from: ctx.account("admin") });
                return true;
              } catch {
                return false;
              }
            },
            call: (ctx: DeployCtx) => ctx.instance("orgVerifier").methods.add_signing_key(keyHash),
          },
        ]),
      ),
      setVerifier_org: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "orgVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(ORG_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(ORG_CLAIM_TYPE, ctx.contract("orgVerifier"), ORG_REWARD),
      },
      // Ethereum address-ownership verifier (self-sovereign, no inner circuit).
      ethVerifier: {
        kind: "contract",
        contract: EthVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        mode: "publish",
      },
      setVerifier_eth: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "ethVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(ETH_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(ETH_CLAIM_TYPE, ctx.contract("ethVerifier"), ETH_REWARD),
      },
      // SSH-key ownership verifier (self-sovereign P-256, no inner circuit).
      sshVerifier: {
        kind: "contract",
        contract: SshVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        salt: new Fr(0x0804n),
        mode: "publish",
      },
      setVerifier_ssh: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "sshVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(SSH_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(SSH_CLAIM_TYPE, ctx.contract("sshVerifier"), SSH_REWARD),
      },
      // SSH-key ownership verifier (self-sovereign ed25519 — the common GitHub
      // key type; a separate contract from the P-256 one, see SshEd25519Verifier).
      sshEd25519Verifier: {
        kind: "contract",
        contract: SshEd25519VerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        salt: new Fr(0x0805n),
        mode: "publish",
      },
      setVerifier_sshEd25519: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "sshEd25519Verifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(SSH_ED25519_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(
              SSH_ED25519_CLAIM_TYPE,
              ctx.contract("sshEd25519Verifier"),
              SSH_ED25519_REWARD,
            ),
      },
      // SSH-key ownership verifier (self-sovereign RSA — GitHub ssh-rsa keys, via
      // zkpassport noir_rsa PKCS#1 v1.5; a separate contract, fixed 3072-bit).
      sshRsaVerifier: {
        kind: "contract",
        contract: SshRsaVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        salt: new Fr(0x0806n),
        mode: "publish",
      },
      setVerifier_sshRsa: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "sshRsaVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(SSH_RSA_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(SSH_RSA_CLAIM_TYPE, ctx.contract("sshRsaVerifier"), SSH_RSA_REWARD),
      },
      // ETH balance + ENS verifier (MPT proofs vs admin-attested state roots).
      // ens_registry = mainnet ENS registry address as a Field.
      ethStateVerifier: {
        kind: "contract",
        contract: EthStateVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        initializerArgs: (resolve) => [
          resolve.account("admin"),
          // ENS registry from the per-network config (canonical on mainnet L1, a
          // controllable mock on Sepolia — real `.eth` names are NameWrapper-owned
          // so they don't satisfy `records[node].owner == you`).
          Fr.fromString(net.ensRegistry),
        ],
        salt: new Fr(0x0803n),
        mode: "publish",
      },
      setVerifier_balance: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "ethStateVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(BALANCE_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(
              BALANCE_CLAIM_TYPE,
              ctx.contract("ethStateVerifier"),
              BALANCE_REWARD,
            ),
      },
      setVerifier_ens: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "ethStateVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(ENS_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(ENS_CLAIM_TYPE, ctx.contract("ethStateVerifier"), ENS_REWARD),
      },
      // ERC-20 balance (13) + ERC-721 holder (14): both served by the same
      // EthStateVerifier (one balanceOf storage proof, claim type picks the badge).
      ...Object.fromEntries(
        [
          { name: "setVerifier_erc20", type: TOKEN_CLAIM_TYPE, reward: TOKEN_REWARD },
          { name: "setVerifier_erc721", type: NFT_CLAIM_TYPE, reward: NFT_REWARD },
        ].map(({ name, type, reward }) => [
          name,
          {
            kind: "action" as const,
            from: (resolve: { account: (a: string) => AztecAddress }) => resolve.account("admin"),
            dependsOn: ["voice", "ethStateVerifier"],
            done: async (ctx: DeployCtx) => {
              try {
                await ctx
                  .instance("voice")
                  .methods.get_verifier(type)
                  .simulate({ from: ctx.account("admin") });
                return true;
              } catch {
                return false;
              }
            },
            call: (ctx: DeployCtx) =>
              ctx.instance("voice").methods.set_verifier(type, ctx.contract("ethStateVerifier"), reward),
          },
        ]),
      ),
      // Aztec token-sale participant (19): pin the AuctionHook + slot on the
      // verifier (init-once), then register the claim type on Voice.
      saleConfig: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["ethStateVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("ethStateVerifier")
              .methods.get_sale_hook()
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("ethStateVerifier")
            .methods.set_sale_config(Fr.fromString(net.saleHook), new Fr(BigInt(net.saleSlot))),
      },
      setVerifier_sale: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "ethStateVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(SALE_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(SALE_CLAIM_TYPE, ctx.contract("ethStateVerifier"), SALE_REWARD),
      },
      // Microsoft 365 workplace verifier: same OrgVerifier contract, second
      // instance pinned to the email_verified-less org_jwt_ms circuit.
      msOrgVerifier: {
        kind: "contract",
        contract: OrgVerifierContract,
        deployer: (resolve) => resolve.account("admin"),
        initializerArgs: (resolve) => [resolve.account("admin"), msOrgVkHash],
        salt: new Fr(0x0801n),
        mode: "publish",
      },
      // Attest Microsoft's JWKS signing keys (init-once per key).
      ...Object.fromEntries(
        msKeys.map((keyHash, i) => [
          `msOrgVerifier_key_${i}`,
          {
            kind: "action" as const,
            from: (resolve: { account: (a: string) => AztecAddress }) =>
              resolve.account("admin"),
            dependsOn: ["msOrgVerifier"],
            done: async (ctx: DeployCtx) => {
              try {
                await ctx
                  .instance("msOrgVerifier")
                  .methods.has_signing_key(keyHash)
                  .simulate({ from: ctx.account("admin") });
                return true;
              } catch {
                return false;
              }
            },
            call: (ctx: DeployCtx) => ctx.instance("msOrgVerifier").methods.add_signing_key(keyHash),
          },
        ]),
      ),
      // Register the Microsoft workplace verifier for its claim type.
      setVerifier_microsoft: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "msOrgVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("voice")
              .methods.get_verifier(MS_ORG_CLAIM_TYPE)
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: (ctx) =>
          ctx
            .instance("voice")
            .methods.set_verifier(MS_ORG_CLAIM_TYPE, ctx.contract("msOrgVerifier"), MS_ORG_REWARD),
      },
      // zkPassport verifier (nationality/age). Deployed only when configured
      // (ZKP_CIRCUITS_VERSION set); the RegistryAnchor it points at was already
      // put on L1 by the pre-step, so its immutable ctor arg is known here.
      ...(zkp
        ? {
            zkPassportVerifier: {
              kind: "contract" as const,
              contract: ZkPassportVerifierContract,
              deployer: (resolve: Resolve) => resolve.account("admin"),
              initializerArgs: () => [
                zkp!.vkHash,
                zkp!.serviceScope,
                zkp!.serviceSubscope,
                EthAddress.fromString(zkp!.registryAnchor),
              ],
              mode: "publish" as const,
            },
            ...Object.fromEntries(
              [
                { name: "setVerifier_nationality", type: ZKP_NATIONALITY_CLAIM_TYPE, reward: ZKP_NATIONALITY_REWARD },
                { name: "setVerifier_age", type: ZKP_AGE_CLAIM_TYPE, reward: ZKP_AGE_REWARD },
              ].map((v) => [
                v.name,
                {
                  kind: "action" as const,
                  from: (resolve: Resolve) => resolve.account("admin"),
                  dependsOn: ["voice", "zkPassportVerifier"],
                  done: async (ctx: DeployCtx) => {
                    try {
                      await ctx
                        .instance("voice")
                        .methods.get_verifier(v.type)
                        .simulate({ from: ctx.account("admin") });
                      return true;
                    } catch {
                      return false;
                    }
                  },
                  call: (ctx: DeployCtx) =>
                    ctx
                      .instance("voice")
                      .methods.set_verifier(v.type, ctx.contract("zkPassportVerifier"), v.reward),
                },
              ]),
            ),
            // Bootstrap the registry roots: read them off L1 and relay the
            // L1->L2 message into the verifier's valid-roots map. Permissionless
            // afterwards — any keeper re-anchors when zkPassport rotates roots.
            anchorRegistryRoots: {
              kind: "action" as const,
              from: (resolve: Resolve) => resolve.account("admin"),
              dependsOn: ["zkPassportVerifier"],
              done: async (ctx: DeployCtx) => {
                const { events } = await getPublicEvents(
                  ctx.node,
                  ZkPassportVerifierContract.events.RootsAnchored,
                  { contractAddress: ctx.contract("zkPassportVerifier") },
                );
                return events.length > 0;
              },
              call: async (ctx: DeployCtx) => {
                const anchored = await anchorRoots({
                  l1RpcUrl: net.l1.bridgeRpcUrl,
                  l1ChainId: net.l1.chainId,
                  l1PrivateKey: requireL1Funder(network),
                  anchorAddress: zkp!.registryAnchor as `0x${string}`,
                  l2Recipient: ctx.contract("zkPassportVerifier"),
                });
                console.error(
                  `  zkPassport roots anchored (cert ${anchored.certRoot.toString()}); waiting for the message...`,
                );
                await waitForL1ToL2Message({
                  node: ctx.node,
                  messageHash: anchored.messageHash,
                  mode: bridgeMode(network),
                });
                return ctx
                  .instance("zkPassportVerifier")
                  .methods.anchor_registry_root(
                    anchored.certRoot,
                    anchored.circuitRoot,
                    new Fr(anchored.messageIndex),
                  );
              },
            },
          }
        : {}),
      // Trustless L1 state anchor: publish VoiceAnchor on the rollup's L1 and
      // bind it to the verifier (init-once). The L1 deploy happens inside
      // `call` (fundVoice's bridge pattern); the returned interaction is the
      // L2 set_portal.
      anchorPortal: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["voice", "ethStateVerifier"],
        done: async (ctx) => {
          try {
            await ctx
              .instance("ethStateVerifier")
              .methods.get_portal()
              .simulate({ from: ctx.account("admin") });
            return true;
          } catch {
            return false;
          }
        },
        call: async (ctx) => {
          const anchorAddress = await deployVoiceAnchor({
            node: ctx.node,
            l1RpcUrl: net.l1.bridgeRpcUrl,
            l1ChainId: net.l1.chainId,
            l1PrivateKey: requireL1Funder(network),
            l2Verifier: ctx.contract("ethStateVerifier"),
          });
          console.error(`  VoiceAnchor on L1 at ${anchorAddress}`);
          return ctx
            .instance("ethStateVerifier")
            .methods.set_portal(EthAddress.fromString(anchorAddress));
        },
      },
      // Bootstrap anchor: post + relay one recent blockhash so header-anchored
      // claims work out of the box. Runs only when the portal was bound this
      // run; keeping anchors fresh afterwards is permissionless (any keeper or
      // user can post + relay one).
      anchorGenesis: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        dependsOn: ["anchorPortal"],
        // Anchor when the portal was freshly bound this run, OR whenever no
        // anchor exists yet — so a re-run after a transient anchor failure (e.g.
        // a load-balanced RPC serving a stale block to `blockhash`) still
        // bootstraps one instead of leaving the verifier with no anchored root.
        done: async (ctx) => {
          if (await ctx.ran("anchorPortal")) return false;
          const { events } = await getPublicEvents(
            ctx.node,
            EthStateVerifierContract.events.BlockhashAnchored,
            { contractAddress: ctx.contract("ethStateVerifier") },
          );
          return events.length > 0;
        },
        call: async (ctx) => {
          const l1RpcUrl = net.l1.bridgeRpcUrl;
          const { result: portal } = await ctx
            .instance("ethStateVerifier")
            .methods.get_portal()
            .simulate({ from: ctx.account("admin") });
          const res = await fetch(l1RpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
          });
          const latest = BigInt(((await res.json()) as { result: string }).result);
          const anchored = await anchorBlock({
            l1RpcUrl,
            l1ChainId: net.l1.chainId,
            l1PrivateKey: requireL1Funder(network),
            anchorAddress: portal.toString() as `0x${string}`,
            // Margin (not just latest-1): load-balanced RPCs answer
            // `eth_blockNumber` from a node that can be a few blocks ahead of the
            // one that executes the tx, so `blockhash(latest-1)` there is a
            // future block → 0 ("blockhash unavailable"). 16 blocks (~3 min on
            // Sepolia) clears the skew, well inside the 256-block window.
            blockNumber: latest - 16n,
          });
          console.error(
            `  anchored L1 block ${anchored.blockNumber} (${anchored.blockHash}); waiting for the message...`,
          );
          await waitForL1ToL2Message({
            node: ctx.node,
            messageHash: anchored.messageHash,
            mode: bridgeMode(network),
          });
          return ctx
            .instance("ethStateVerifier")
            .methods.anchor_root(
              new Fr(anchored.blockNumber),
              anchored.hashHi,
              anchored.hashLo,
              new Fr(anchored.messageIndex),
            );
        },
      },
      // Fund the sponsorship reserve: bridge FJ from L1 to the Voice contract,
      // then claim it on L2. Idempotent — skipped once Voice holds Fee Juice.
      fundVoice: {
        kind: "action",
        from: (resolve) => resolve.account("admin"),
        // setVerifier_org is only here to push this into the next wave: the
        // registration actions + this one would batch to 6 calls (5 + fee),
        // over the protocol's per-tx max.
        dependsOn: ["voice", "setVerifier_org"],
        done: async (ctx) =>
          (await voicePublicFeeJuice(ctx.wallet, ctx.contract("voice"), ctx.account("admin"))) >
          0n,
        call: async (ctx) => {
          const voiceAddress = ctx.contract("voice");
          console.error(`Bridging ${RESERVE_FUND_AMOUNT} FJ wei to Voice ${voiceAddress.toString()}...`);
          const { claim } = await bridge({
            node: ctx.node,
            recipient: voiceAddress,
            l1RpcUrl: net.l1.bridgeRpcUrl,
            l1ChainId: net.l1.chainId,
            amount: RESERVE_FUND_AMOUNT,
            l1PrivateKey: resolveL1Funder(network),
            mode: bridgeMode(network),
          });
          return FeeJuiceContract.at(ctx.wallet).methods.claim(
            voiceAddress,
            claim.claimAmount,
            claim.claimSecret,
            claim.messageLeafIndex,
          );
        },
      },
    },
    // The zkPassport steps are conditional, so the inferred ctx may lack that
    // alias; writeAppDeployment reads it defensively (try/catch).
    output: (ctx) => writeAppDeployment(network, nodeUrl, ctx as unknown as DeployCtx),
  });
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
