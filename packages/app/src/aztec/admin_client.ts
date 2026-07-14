/**
 * Operator tooling behind the admin dashboard.
 *
 * Monitoring (`fetchStats`) is permissionless — it reads public views and
 * events. Actions require unlocking the admin account: the operator pastes
 * `VOICE_ADMIN_SECRET`, the same initializerless Schnorr account the deploy
 * framework derives (secret + universal salt) is recreated in the browser
 * wallet, and its address is checked against the contract's `get_admin()`.
 *
 * Fees: admin txs are NOT Voice-sponsored (they're plain admin calls). On
 * local networks the canonical SponsoredFPC pays; elsewhere the admin account
 * pays from its own Fee Juice (the deploy flow funds it).
 */
import { Fr } from "@aztec/aztec.js/fields";
import { AztecAddress } from "@aztec/aztec.js/addresses";
import type { AztecNode } from "@aztec/aztec.js/node";
import type { EmbeddedWallet } from "@aztec/wallets/embedded";
import { deriveMasterMessageSigningSecretKey } from "@aztec/stdlib/keys";
import { getContractInstanceFromInstantiationParams } from "@aztec/stdlib/contract";
import { SponsoredFeePaymentMethod } from "@aztec/aztec.js/fee";
import { SponsoredFPCContractArtifact } from "@aztec/noir-contracts.js/SponsoredFPC";
import { SPONSORED_FPC_SALT } from "@aztec/constants";
import { FeeJuiceContract } from "@aztec/aztec.js/protocol";
import { getPublicEvents } from "@aztec/aztec.js/events";

import type { VoiceContract } from "@voice/contracts/Voice";
import type { Deployment, OidcProviderName } from "./deployment.ts";
import { keyHashFromJwkModulus } from "../../../../scripts/jwk_hash.ts";

const loadOrgVerifier = () => import("@voice/contracts/OrgVerifier");
const loadEthStateVerifier = () => import("@voice/contracts/EthStateVerifier");

export interface ConfigValues {
  post_price: bigint;
  reply_price: bigint;
  upvote_price: bigint;
  author_share_bps: bigint;
  register_grant: bigint;
  wei_per_db: bigint;
}

export interface VoiceStats {
  admin: string;
  minted: bigint;
  burned: bigint;
  circulating: bigint;
  /** Voice's public Fee Juice balance (the sponsorship reserve), in wei. */
  reserveWei: bigint;
  /** Circulating dB valued at wei_per_db — what top-ups imply the reserve owes. */
  liabilityWei: bigint;
  currentConfig: ConfigValues;
  scheduledConfig: { config: ConfigValues; effectiveAt: number; pending: boolean };
  /** Latest trustlessly anchored L1 block (null = none anchored). */
  latestAnchor: { blockNumber: bigint; count: number } | null;
  /** Claim types registered on-chain, probed against the registry. */
  verifierStatus: Array<{ type: string; name: string; registered: boolean; reward: bigint | null }>;
}

function toConfigValues(raw: Record<string, unknown>): ConfigValues {
  const f = (k: string) => BigInt((raw[k] as { toString(): string }).toString());
  return {
    post_price: f("post_price"),
    reply_price: f("reply_price"),
    upvote_price: f("upvote_price"),
    author_share_bps: f("author_share_bps"),
    register_grant: f("register_grant"),
    wei_per_db: f("wei_per_db"),
  };
}

/** Permissionless monitoring snapshot — public views + events only. */
export async function fetchStats(
  deployment: Deployment,
  wallet: EmbeddedWallet,
  voice: VoiceContract,
  node: AztecNode,
  viewer: AztecAddress,
): Promise<VoiceStats> {
  const from = viewer;
  const feeJuice = FeeJuiceContract.at(wallet);

  const [supply, adminRes, configRes, scheduledRes, reserveRes] = [
    await voice.methods.get_supply().simulate({ from }),
    await voice.methods.get_admin().simulate({ from }),
    await voice.methods.get_config().simulate({ from }),
    await voice.methods.get_scheduled_config().simulate({ from }),
    await feeJuice.methods.balance_of_public(voice.address).simulate({ from }),
  ];

  const minted = BigInt(supply.result[0].toString());
  const burned = BigInt(supply.result[1].toString());
  const circulating = minted - burned;
  const currentConfig = toConfigValues(configRes.result as never);
  const [schedCfg, schedAt] = scheduledRes.result as [never, { toString(): string }];
  const effectiveAt = Number(schedAt.toString()) * 1000;
  const scheduled = toConfigValues(schedCfg);

  // Verifier registry: one probe per registry type (revert = not registered).
  const verifierStatus = [];
  for (const c of deployment.claims) {
    try {
      const { result } = await voice.methods.get_reward(BigInt(c.type)).simulate({ from });
      verifierStatus.push({
        type: c.type,
        name: c.name,
        registered: true,
        reward: BigInt(result.toString()),
      });
    } catch {
      verifierStatus.push({ type: c.type, name: c.name, registered: false, reward: null });
    }
  }

  // Anchors from events (no PXE involved).
  const { EthStateVerifierContract } = await loadEthStateVerifier();
  const { events: anchors } = await getPublicEvents<{ block_number: bigint }>(
    node,
    EthStateVerifierContract.events.BlockhashAnchored,
    { contractAddress: AztecAddress.fromStringUnsafe(deployment.verifiers.ethState) },
  );
  const latestAnchor =
    anchors.length === 0
      ? null
      : {
          blockNumber: anchors.reduce(
            (max, e) => (e.event.block_number > max ? e.event.block_number : max),
            0n,
          ),
          count: anchors.length,
        };

  return {
    admin: adminRes.result.toString(),
    minted,
    burned,
    circulating,
    reserveWei: BigInt(reserveRes.result.toString()),
    liabilityWei: circulating * currentConfig.wei_per_db,
    currentConfig,
    scheduledConfig: {
      config: scheduled,
      effectiveAt,
      pending: effectiveAt > Date.now(),
    },
    latestAnchor,
    verifierStatus,
  };
}

export class AdminClient {
  private constructor(
    private readonly wallet: EmbeddedWallet,
    private readonly voice: VoiceContract,
    private readonly node: AztecNode,
    private readonly deployment: Deployment,
    readonly address: AztecAddress,
    private readonly fee: { paymentMethod?: unknown } | undefined,
  ) {}

  /**
   * Recreate the admin account from its secret and verify it against the
   * contract. Returns null when the secret doesn't derive the on-chain admin.
   */
  static async unlock(
    deployment: Deployment,
    wallet: EmbeddedWallet,
    voice: VoiceContract,
    node: AztecNode,
    secretHex: string,
  ): Promise<AdminClient | null> {
    const secret = Fr.fromString(secretHex.trim());
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.fromString(deployment.salt),
      deriveMasterMessageSigningSecretKey(secret),
    );
    const { result } = await voice.methods.get_admin().simulate({ from: account.address });
    if (result.toString() !== account.address.toString()) return null;

    // Local networks: the canonical SponsoredFPC pays admin fees.
    let fee: { paymentMethod?: unknown } | undefined;
    if (deployment.network === "local") {
      const fpc = await getContractInstanceFromInstantiationParams(SponsoredFPCContractArtifact, {
        salt: new Fr(SPONSORED_FPC_SALT),
      });
      await wallet.registerContract(fpc, SponsoredFPCContractArtifact);
      fee = { paymentMethod: new SponsoredFeePaymentMethod(fpc.address) };
    }
    return new AdminClient(wallet, voice, node, deployment, account.address, fee);
  }

  private sendOpts() {
    return { from: this.address, ...(this.fee ? { fee: this.fee as never } : {}) };
  }

  /** Schedule a config change (effective after the on-chain delay). */
  async setConfig(config: ConfigValues): Promise<void> {
    await this.voice.methods.set_config(config).send(this.sendOpts());
  }

  /** Attest an L1 state root (cross-chain trust anchor). `0x` + 64 hex. */
  async attestStateRoot(rootHex: string): Promise<void> {
    const clean = rootHex.trim().replace(/^0x/, "").padStart(64, "0");
    if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error("State root must be 32 bytes of hex");
    // Same little-endian-per-u64 limb convention as the MPT module.
    const limbs = Array.from({ length: 4 }, (_, i) => {
      let limb = 0n;
      for (let j = 7; j >= 0; j--) {
        limb = (limb << 8n) | BigInt(parseInt(clean.slice((i * 8 + j) * 2, (i * 8 + j) * 2 + 2), 16));
      }
      return limb;
    });
    const { EthStateVerifierContract } = await loadEthStateVerifier();
    const verifier = EthStateVerifierContract.at(
      AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState),
      this.wallet,
    );
    await verifier.methods.attest_state_root(limbs).send(this.sendOpts());
  }

  /** Relay an anchored L1 blockhash into the verifier (permissionless; the
   * admin account just pays the fee). */
  async relayAnchor(args: {
    blockNumber: bigint;
    hashHi: Fr;
    hashLo: Fr;
    messageIndex: bigint;
  }): Promise<void> {
    const { EthStateVerifierContract } = await loadEthStateVerifier();
    const verifier = EthStateVerifierContract.at(
      AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState),
      this.wallet,
    );
    await verifier.methods
      .anchor_root(new Fr(args.blockNumber), args.hashHi, args.hashLo, new Fr(args.messageIndex))
      .send(this.sendOpts());
  }

  /**
   * Fetch a provider's live JWKS and attest any keys the verifier is missing.
   * Returns how many new keys were attested (JWKS rotation ops).
   */
  async refreshJwksKeys(provider: OidcProviderName): Promise<number> {
    const { OrgVerifierContract } = await loadOrgVerifier();
    const verifier = OrgVerifierContract.at(
      AztecAddress.fromStringUnsafe(this.deployment.verifiers[provider]),
      this.wallet,
    );
    const res = await fetch(this.deployment.oidc[provider].jwksUrl);
    const { keys } = (await res.json()) as { keys: Array<{ n: string; alg?: string; kty: string }> };
    const rs256 = keys.filter((k) => k.kty === "RSA" && (!k.alg || k.alg === "RS256"));

    let added = 0;
    for (const key of rs256) {
      const hash = await keyHashFromJwkModulus(key.n);
      const attested = await verifier.methods
        .has_signing_key(hash)
        .simulate({ from: this.address })
        .then(() => true)
        .catch(() => false);
      if (!attested) {
        await verifier.methods.add_signing_key(hash).send(this.sendOpts());
        added++;
      }
    }
    return added;
  }

  /** Register a verifier for a claim type (init-once per type). */
  async setVerifier(claimType: bigint, verifier: string, reward: bigint): Promise<void> {
    await this.voice.methods
      .set_verifier(claimType, AztecAddress.fromStringUnsafe(verifier), reward)
      .send(this.sendOpts());
  }

  /** Dev faucet: mint dB to an account. */
  async grant(user: string, amount: bigint): Promise<void> {
    const to = AztecAddress.fromStringUnsafe(user);
    await this.voice.methods.grant(to, amount).send({
      ...this.sendOpts(),
      additionalScopes: [to],
    });
  }
}
