/**
 * `VoiceClient` — everything a connected user can do, bound to one network.
 *
 * The defining trick: every write is a *sponsored* transaction. Voice's own
 * functions are fee entrypoints, so we send with `from: NO_FROM` — the user's
 * account contract never executes; the tx enters at Voice's function, which
 * bills dB from the user's private notes and pays the fee-juice itself.
 * A brand-new browser profile can register, post, and upvote holding nothing.
 */
import { createAztecNodeClient, type AztecNode } from "@aztec/aztec.js/node";
import { BlockNumber } from "@aztec/foundation/branded-types";
import { Fr } from "@aztec/aztec.js/fields";
import { AztecAddress } from "@aztec/aztec.js/addresses";
import { NO_FROM } from "@aztec/aztec.js/account";
import { NO_WAIT, type ContractFunctionInteraction } from "@aztec/aztec.js/contracts";
import type { ContractArtifact } from "@aztec/aztec.js/abi";
import { getPublicEvents } from "@aztec/aztec.js/events";
import { deriveMasterMessageSigningSecretKey } from "@aztec/stdlib/keys";
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";

import { Capsule } from "@aztec/stdlib/tx";
import { VoiceEmbeddedWallet } from "./embedded_wallet.ts";
import { txProgress } from "./tx_progress.ts";

import type { VoiceContract } from "@voice/contracts/Voice";
import { stringToFields, fieldsToString, NAME_FIELDS, CONTENT_FIELDS } from "@voice/contracts/encoding";
import { nationalityBadge } from "./nationality.ts";
import {
  parseSshSig,
  buildSshBlob,
  buildEd25519Capsule,
  buildRsaCapsule,
  RSA_SUPPORTED_BITS,
  SSH_NAMESPACE,
} from "@voice/contracts/ssh";
import { sha256 } from "viem";
import type { ClaimInfo, Deployment, OidcProviderName, ZkPassportQuery } from "./deployment.ts";
import { startSignIn, proveOidcClaim, type OrgClaimPhase } from "./org_claim.ts";
// Lazy-loaded (below) so the heavy @zkpassport SDK stays out of the eager
// bundle/dev graph — only pulled when a passport claim actually runs.
import type { ZkPassportPhase, ZkPassportProof } from "./zkpassport_claim.ts";
const loadZkPassportClaim = () => import("./zkpassport_claim.ts");
import {
  buildBalanceProof,
  signBinding,
  type Eip1193Provider,
  type EthClaimPhase,
} from "./eth_claim.ts";
import {
  nodeCapsules,
  ACCOUNT_NODE_SEP,
  STORAGE_NODE_SEP,
  buildTokenProof,
  buildEnsProof,
  fetchHeaderRlp,
  headerCapsuleFields,
} from "../../../../scripts/eth_state_proof.ts";
import { bridgeForTopup, waitForDeposit, type TopupPhase } from "./topup.ts";
// Type-only: the admin module pulls in @aztec/noir-contracts.js (a Node-ish
// artifact bundle that touches `tty` at eval and white-screens the browser).
// Loaded lazily below, only when the operator opens the dashboard.
import type { AdminClient, VoiceStats } from "./admin_client.ts";
const loadAdminClient = () => import("./admin_client.ts");

const loadVoiceContract = () => import("@voice/contracts/Voice");
const loadOrgVerifierContract = () => import("@voice/contracts/OrgVerifier");
const loadEthStateVerifierContract = () => import("@voice/contracts/EthStateVerifier");
const loadSshVerifierContract = () => import("@voice/contracts/SshVerifier");
const loadSshEd25519VerifierContract = () => import("@voice/contracts/SshEd25519Verifier");
const loadSshRsaVerifierContract = () => import("@voice/contracts/SshRsaVerifier");
const loadZkPassportVerifierContract = () => import("@voice/contracts/ZkPassportVerifier");

const PROOF_CAPSULE_SLOT = new Fr(1n); // BalanceClaimHints (also token account side)
// zkPassport disclose preimage (mask + disclosed MRZ bytes), country claim only.
// Slot numbers are per-verifier-contract, so reusing 2 here (vs ENS's slot 2 on
// a different contract) is fine.
const ZKP_DISCLOSE_SLOT = new Fr(2n);
const ENS_ACCOUNT_CAPSULE_SLOT = new Fr(2n);
const ENS_STORAGE_CAPSULE_SLOT = new Fr(3n);
const HEADER_CAPSULE_SLOT = new Fr(4n);
const TOKEN_STORAGE_CAPSULE_SLOT = new Fr(5n);
const SSH_CAPSULE_SLOT = new Fr(1n); // SshVerifier CAPSULE_SLOT (its own address space)

/** Shown when an MPT claim (balance/ENS/token) is attempted with no fresh L1
 * anchor — the user refreshes the anchor (Verify panel) first. */
const ANCHOR_MISSING =
  "No anchored L1 block yet — hit “Refresh anchor” in the Verify panel, wait for it to land, then retry";

/** Pack an ENS label ("voicetest") into a right-aligned Field — the claim_value
 * the ENS verifier recomputes from the proven label bytes. */
function packLabelField(label: string): Fr {
  let v = 0n;
  for (const b of new TextEncoder().encode(label)) v = v * 256n + BigInt(b);
  return new Fr(v);
}

/** The steps `connect` narrates as they happen, for the setup screen. */
export type SetupPhase = "connect" | "account" | "register" | "done" | "error";

export interface FeedPost {
  messageId: bigint;
  pseudonymId: bigint;
  author: string;
  /** Author's badges (all attached claims), pre-rendered as labels. */
  authorBadges: BadgeInfo[];
  content: string;
  parentId: bigint;
  nonce: bigint;
  upvotes: number;
  /** Claim-attested upvotes: e.g. "aztec-labs.com" for each badged like. */
  attributions: string[];
  /** Uncollected earnings pot; only populated for the caller's own posts. */
  earnings: bigint;
  blockNumber: number;
  /** L2 block timestamp, ms since epoch (null while the header loads). */
  timestamp: number | null;
  txHash: string;
  mine: boolean;
  upvotedByMe: boolean;
  /** Optimistic entry: enqueued/in-flight, not yet confirmed on-chain. */
  pending?: boolean;
}

export interface BadgeInfo {
  type: bigint;
  kind: ClaimInfo["kind"];
  /** Rendered label, e.g. "aztec-labs.com", "0x12ab…34cd", "≥ 100 ETH". */
  label: string;
}

export interface ClaimStatus {
  info: ClaimInfo;
  /** The attached claim value, 0n when not claimed. */
  value: bigint;
  /** Rendered label when attached. */
  label: string | null;
}

export interface Profile {
  pseudonymId: bigint;
  name: string;
  /** Every registry claim type with its attached value (0n = not claimed). */
  claims: ClaimStatus[];
  /** First workplace badge (Google/MS), for upvote attribution. */
  orgClaim: { type: bigint; value: bigint; domain: string } | null;
}

export type VerifyPhase =
  | "signin"
  | OrgClaimPhase
  | EthClaimPhase
  | TopupPhase
  | ZkPassportPhase;

const ACCOUNT_KEY = "voice:account";
const UPVOTES_KEY = "voice:upvoted";

/** Max claims an upvote may flash — mirrors `MAX_ATTRIBUTIONS` in the contract. */
export const MAX_ATTRIBUTIONS = 4;

/** A claim the upvoter attaches: its type + the attested value to prove. */
export interface Attribution {
  type: bigint;
  value: bigint;
}

/** Pack attributions into the two fixed-length `[Field; MAX_ATTRIBUTIONS]` arrays
 * the contract expects — non-zero entries first, zero-padded. Enforces ≥1 (the
 * contract also asserts it) and the cap. */
function packAttributions(attributions: Attribution[]): { types: bigint[]; values: bigint[] } {
  const nonzero = attributions.filter((a) => a.type !== 0n);
  if (nonzero.length === 0) throw new Error("An upvote must attach at least one claim");
  if (nonzero.length > MAX_ATTRIBUTIONS) {
    throw new Error(`At most ${MAX_ATTRIBUTIONS} claims can be attached to an upvote`);
  }
  const types = Array.from({ length: MAX_ATTRIBUTIONS }, (_, i) => nonzero[i]?.type ?? 0n);
  const values = Array.from({ length: MAX_ATTRIBUTIONS }, (_, i) => nonzero[i]?.value ?? 0n);
  return { types, values };
}

/** Max earnings pots collected in one call — mirrors `MAX_SWEEPS` in the
 * contract. `post`/`upvote` fold in a collect of up to this many pots; the
 * "collect all" button sweeps this many per tx. */
export const MAX_SWEEPS = 4;

/** An uncollected earnings pot: the post's nonce + the dB in it. */
export interface Pot {
  nonce: bigint;
  amount: bigint;
}

/** Pack pots into the `[Field; MAX_SWEEPS]` (nonces, amounts) pair the contract
 * takes — zero-padded. Caller has already capped at MAX_SWEEPS. */
function packSweeps(pots: Pot[]): { nonces: bigint[]; amounts: bigint[] } {
  const nonces = Array.from({ length: MAX_SWEEPS }, (_, i) => pots[i]?.nonce ?? 0n);
  const amounts = Array.from({ length: MAX_SWEEPS }, (_, i) => pots[i]?.amount ?? 0n);
  return { nonces, amounts };
}

function loadStoredAccount(): { secret: Fr; salt: Fr } | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY);
    if (!raw) return null;
    const { secret, salt } = JSON.parse(raw) as { secret: string; salt: string };
    return { secret: Fr.fromString(secret), salt: Fr.fromString(salt) };
  } catch {
    return null;
  }
}

function storeAccount(secret: Fr, salt: Fr): void {
  try {
    localStorage.setItem(
      ACCOUNT_KEY,
      JSON.stringify({ secret: secret.toString(), salt: salt.toString() }),
    );
  } catch {
    /* storage unavailable — session-only account */
  }
}

/** Local record of which messages this account upvoted (the nullifier is private). */
function loadMyUpvotes(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(UPVOTES_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function storeMyUpvote(messageId: bigint): void {
  try {
    const all = loadMyUpvotes();
    all.add(messageId.toString());
    localStorage.setItem(UPVOTES_KEY, JSON.stringify([...all]));
  } catch {
    /* ignore */
  }
}

/** Render a claim value as a human badge label. */
export function claimLabel(info: ClaimInfo | undefined, value: bigint): string {
  if (value === 0n) return "";
  switch (info?.kind) {
    case "oidc":
      // Workplace claims prove an employer domain (Google org_jwt / MS org_jwt_ms).
      return `🏢 ${fieldsToString([value])}`;
    case "eth-balance":
      return `⟠ ≥ ${value} ETH`;
    case "ens":
      return `⟠ ${fieldsToString([value])}.eth`;
    case "erc20": {
      // claim value is the packed 20-byte token address.
      const hex = value.toString(16).padStart(40, "0");
      return `◈ 0x${hex.slice(0, 4)}…${hex.slice(-4)}`;
    }
    case "erc721": {
      const hex = value.toString(16).padStart(40, "0");
      return `🖼 0x${hex.slice(0, 4)}…${hex.slice(-4)}`;
    }
    case "ssh":
    case "ssh-ed25519":
    case "ssh-rsa":
      // value = packed GitHub username (the fingerprint is the nullifier).
      return `🔑 github.com/${fieldsToString([value])}`;
    case "sale":
      // Binary "participated" marker — the amount stays private.
      return "🎟 Aztec token sale";
    case "supporter": {
      // value = cumulative Fee Juice (wei) contributed via top-ups.
      const whole = value / 10n ** 18n;
      const frac = ((value % 10n ** 18n) / 10n ** 14n).toString().padStart(4, "0");
      return `🎗 funded ${whole}.${frac} FJ`;
    }
    case "mock": // local (faucet) age/nationality twins
    case "zkpassport": // real passport (testnet/mainnet): nationality = packed
      // alpha-3 (e.g. 4543312 → "ESP" → "🇪🇸 ESP"), age18 = binary marker.
      return info.type === "2" ? "18+" : nationalityBadge(fieldsToString([value]));
    default:
      return value.toString();
  }
}

export class VoiceClient {
  private readonly blockTimestamps = new Map<number, number>();

  private constructor(
    private readonly wallet: VoiceEmbeddedWallet,
    private readonly voice: VoiceContract,
    private readonly account: AztecAddress,
    readonly deployment: Deployment,
    private readonly node: AztecNode,
  ) {}

  get address(): AztecAddress {
    return this.account;
  }

  /** Export the account key material (secret + salt) for backup. */
  static exportAccount(): string | null {
    try {
      return localStorage.getItem(ACCOUNT_KEY);
    } catch {
      return null;
    }
  }

  static hasStoredAccount(): boolean {
    return loadStoredAccount() !== null;
  }

  /** Import a previously exported account. Throws on malformed input. */
  static importAccount(json: string): void {
    const { secret, salt } = JSON.parse(json) as { secret: string; salt: string };
    storeAccount(Fr.fromString(secret), Fr.fromString(salt)); // validates both
  }

  /**
   * CONNECT: node → in-browser wallet (proving follows the network) →
   * initializerless Schnorr account (no deploy tx, persisted in localStorage) →
   * register the published Voice contract + every verifier from the node.
   */
  static async connect(
    deployment: Deployment,
    onPhase?: (phase: SetupPhase) => void,
  ): Promise<VoiceClient> {
    onPhase?.("connect");
    const node = createAztecNodeClient(deployment.nodeUrl);
    const { realProofs } = await node.getNodeInfo();
    const wallet = await VoiceEmbeddedWallet.create<VoiceEmbeddedWallet>(node, {
      pxe: {
        proverEnabled: realProofs,
        // Client-IVC CRS must cover the largest circuit in the fold. bb.js
        // defaults to 2^19 points — enough for OIDC/ETH-address claims, but the
        // anchored balance/ENS/token claims (MPT walk + block-header keccak)
        // reach ~2^20, so the default fails with "prover trying to get too many
        // points in MemBn254CrsFactory". Size up (2^21 = headroom over the
        // two-walk ENS/token claims).
        proverOrOptions: { srsSize: 2 ** 21 },
      },
    });

    onPhase?.("account");
    const saved = loadStoredAccount();
    const secret = saved?.secret ?? Fr.random();
    const salt = saved?.salt ?? Fr.random();
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      salt,
      deriveMasterMessageSigningSecretKey(secret),
    );
    storeAccount(secret, salt);

    onPhase?.("register");
    const { VoiceContract, VoiceContractArtifact } = await loadVoiceContract();
    const voiceAddress = AztecAddress.fromStringUnsafe(deployment.contractAddress);
    // Registration is persisted (sqlite-opfs, rollup-keyed), so on every reload
    // after the first the PXE already has the instance + its class: skip the
    // node round-trip and the re-register. Voice's own artifact is loaded either
    // way — `VoiceContract.at` needs it, as does the feed's event decoding.
    if (!(await wallet.hasContract(voiceAddress))) {
      const instance = await node.getContract(voiceAddress);
      if (!instance) {
        throw new Error(
          `Voice is not published at ${deployment.contractAddress} on "${deployment.network}". ` +
            "Run `npm run deploy` first, then reload.",
        );
      }
      await wallet.registerContract(instance, VoiceContractArtifact);
    }
    const voice = VoiceContract.at(voiceAddress, wallet);

    // Verifiers are called from Voice.claim / register_with_claim, so the wallet
    // needs each one it might dispatch to. Every OIDC provider shares the
    // OrgVerifier artifact (one instance each); the ETH-state + SSH verifiers
    // have their own. Drive the list off the registry so widening providers
    // needs no change here.
    //
    // The artifacts stay behind thunks: they're ~19 MB of JSON across the seven
    // contracts, and each import costs a chunk fetch + `loadContractArtifact` +
    // the class-id hashing `registerContractClass` does. A warm PXE store needs
    // none of that, so `hasContract` (a local read) gates the import itself —
    // not just the registration.
    const oidcProviders = deployment.claims
      .filter((c) => c.kind === "oidc" && c.provider)
      .map((c) => c.provider!);
    const verifiers: Array<readonly [string, () => Promise<ContractArtifact>]> = [
      ...oidcProviders.map(
        (p) =>
          [
            deployment.verifiers[p],
            async () => (await loadOrgVerifierContract()).OrgVerifierContractArtifact,
          ] as const,
      ),
      [
        deployment.verifiers.ethState,
        async () => (await loadEthStateVerifierContract()).EthStateVerifierContractArtifact,
      ],
      [
        deployment.verifiers.ssh,
        async () => (await loadSshVerifierContract()).SshVerifierContractArtifact,
      ],
      [
        deployment.verifiers.sshEd25519,
        async () => (await loadSshEd25519VerifierContract()).SshEd25519VerifierContractArtifact,
      ],
      [
        deployment.verifiers.sshRsa,
        async () => (await loadSshRsaVerifierContract()).SshRsaVerifierContractArtifact,
      ],
      // Only once the deploy has wired the zkPassport verifier.
      ...(deployment.verifiers.zkpassport
        ? [
            [
              deployment.verifiers.zkpassport,
              async () =>
                (await loadZkPassportVerifierContract()).ZkPassportVerifierContractArtifact,
            ] as const,
          ]
        : []),
    ];
    await Promise.all(
      verifiers.map(async ([address, loadArtifact]) => {
        const addr = AztecAddress.fromStringUnsafe(address);
        if (await wallet.hasContract(addr)) return;
        const found = await node.getContract(addr);
        if (found) await wallet.registerContract(found, await loadArtifact());
      }),
    );

    onPhase?.("done");
    return new VoiceClient(wallet, voice, account.address, deployment, node);
  }

  /** Sponsored-send options: Voice's function is the tx entrypoint, Voice pays. */
  private sponsoredOpts(extraScopes: AztecAddress[] = []) {
    return {
      from: NO_FROM as typeof NO_FROM,
      sendMessagesAs: this.account,
      additionalScopes: [this.account, this.voice.address, ...extraScopes],
    };
  }

  private claimInfo(type: bigint): ClaimInfo | undefined {
    return this.deployment.claims.find((c) => BigInt(c.type) === type);
  }

  /** Claim type for a registry `kind` — the registry is the single source of
   * truth for type numbers (no magic literals in the flow methods). */
  private claimTypeFor(kind: ClaimInfo["kind"]): bigint {
    const info = this.deployment.claims.find((c) => c.kind === kind);
    if (!info) throw new Error(`No ${kind} claim registered on this network`);
    return BigInt(info.type);
  }

  /** All ClaimAttached events — the public claims state, read off the node
   * (no PXE simulation; the PXE serializes jobs and starves under sim spam). */
  private async fetchClaimEvents() {
    const { VoiceContract } = await loadVoiceContract();
    return getPublicEvents<{
      pseudonym_id: bigint;
      claim_type: bigint;
      claim_value: bigint;
    }>(this.node, VoiceContract.events.ClaimAttached, {
      contractAddress: AztecAddress.fromStringUnsafe(this.deployment.contractAddress),
    });
  }

  /** The connected account's profile, or null before registration. */
  async getProfile(): Promise<Profile | null> {
    const { result } = await this.voice.methods
      .get_pseudonym_id(this.account)
      .simulate({ from: this.account });
    const pseudonymId = BigInt(result.toString());
    if (pseudonymId === 0n) return null;

    const [{ result: name }, claimEvents] = await Promise.all([
      this.voice.methods.get_name(pseudonymId).simulate({ from: this.account }),
      this.fetchClaimEvents(),
    ]);

    const attached = new Map<string, bigint>();
    for (const e of claimEvents.events) {
      if (e.event.pseudonym_id === pseudonymId) {
        attached.set(e.event.claim_type.toString(), e.event.claim_value);
      }
    }
    const claims: ClaimStatus[] = this.deployment.claims.map((info) => {
      const value = attached.get(info.type) ?? 0n;
      return { info, value, label: value === 0n ? null : claimLabel(info, value) };
    });

    // Attribution flashes a workplace domain — every oidc claim now carries one.
    const org = claims.find((c) => c.value !== 0n && c.info.kind === "oidc");
    return {
      pseudonymId,
      name: fieldsToString(name as bigint[]),
      claims,
      orgClaim: org
        ? { type: BigInt(org.info.type), value: org.value, domain: fieldsToString([org.value]) }
        : null,
    };
  }

  /** dB balance (sum of this account's private notes). */
  async getBalance(): Promise<bigint> {
    const { result } = await this.voice.methods
      .get_balance(this.account)
      .simulate({ from: this.account });
    return BigInt(result.toString());
  }

  /** Register a pseudonym. Sponsored; only open where the faucet grant is on. */
  async register(name: string): Promise<void> {
    await this.voice.methods
      .register(this.account, stringToFields(name, NAME_FIELDS))
      .send(this.sponsoredOpts());
  }

  // ── Job-queue send methods ─────────────────────────────────────────────
  //
  // These mirror the plain actions but (a) send with NO_WAIT so they return
  // the tx hash the instant it's submitted — the job queue persists it and
  // polls for inclusion, so a crash after submit resumes without re-proving;
  // (b) run under `txProgress.runWithTxId(jobId, …)` so the wallet's phase
  // events map back to the job; (c) take fixed nonces so a resumed job is
  // reproducible (same message_id) for the idempotency checks below.

  private sendJob(
    jobId: string,
    interaction: ContractFunctionInteraction,
    extraScopes: AztecAddress[] = [],
  ): Promise<string> {
    return txProgress.runWithTxId(jobId, async () => {
      const { txHash } = await interaction.send({
        ...this.sponsoredOpts(extraScopes),
        wait: NO_WAIT,
      });
      return txHash.toString();
    });
  }

  sendRegister(name: string, jobId: string): Promise<string> {
    return this.sendJob(
      jobId,
      this.voice.methods.register(this.account, stringToFields(name, NAME_FIELDS)),
    );
  }

  /** Re-read the current earnings of the given own-post nonces and return the
   * still-funded ones (up to MAX_SWEEPS), freshest first. Read at call time so
   * the amount matches the tx's anchor block — a stale amount would fail the
   * contract's exact historical check. Shared by the folded-in collect (post/
   * upvote) and the "collect all" button. */
  async pendingPots(candidateNonces: bigint[]): Promise<Pot[]> {
    const profile = await this.getProfile();
    if (!profile) return [];
    const pots: Pot[] = [];
    for (const nonce of candidateNonces) {
      if (pots.length >= MAX_SWEEPS) break;
      const messageId = (await poseidon2Hash([new Fr(profile.pseudonymId), new Fr(nonce)])).toBigInt();
      const amount = await this.getEarnings(messageId);
      if (amount > 0n) pots.push({ nonce, amount });
    }
    return pots;
  }

  async sendPost(
    content: string,
    parentId: bigint,
    nonce: Fr,
    jobId: string,
    collectNonces: bigint[] = [],
  ): Promise<string> {
    const { nonces, amounts } = packSweeps(await this.pendingPots(collectNonces));
    return this.sendJob(
      jobId,
      this.voice.methods.post(
        this.account,
        stringToFields(content, CONTENT_FIELDS),
        parentId,
        nonce,
        nonces,
        amounts,
      ),
    );
  }

  async sendUpvote(
    messageId: bigint,
    attributions: Attribution[],
    jobId: string,
    collectNonces: bigint[] = [],
  ): Promise<string> {
    const { types, values } = packAttributions(attributions);
    const { nonces, amounts } = packSweeps(await this.pendingPots(collectNonces));
    return this.sendJob(
      jobId,
      this.voice.methods.upvote(this.account, messageId, types, values, nonces, amounts),
    );
  }

  /** Collect all the given own-post pots in one sponsored tx (the "collect all"
   * button). Throws if none are still funded so the caller can no-op. */
  async sendSweep(collectNonces: bigint[], jobId: string): Promise<string> {
    const pots = await this.pendingPots(collectNonces);
    if (pots.length === 0) throw new Error("Nothing to collect");
    const { nonces, amounts } = packSweeps(pots);
    return this.sendJob(jobId, this.voice.methods.sweep(this.account, nonces, amounts));
  }

  /** message_id = poseidon2([pseudonym_id, nonce]) — the deterministic id a
   * `post` job derives so resumption can check whether it already landed. */
  async computeMessageId(nonce: Fr): Promise<bigint> {
    const profile = await this.getProfile();
    if (!profile) throw new Error("No profile");
    return (await poseidon2Hash([new Fr(profile.pseudonymId), nonce])).toBigInt();
  }

  /** Author pseudonym of a message (0 if it doesn't exist). Idempotency check. */
  async getAuthor(messageId: bigint): Promise<bigint> {
    const { result } = await this.voice.methods
      .get_author(messageId)
      .simulate({ from: this.account });
    return BigInt(result.toString());
  }

  async getEarnings(messageId: bigint): Promise<bigint> {
    const { result } = await this.voice.methods
      .get_earnings(messageId)
      .simulate({ from: this.account });
    return BigInt(result.toString());
  }

  /** True once this account has a registered pseudonym. */
  async isRegistered(): Promise<boolean> {
    return (await this.getProfile()) !== null;
  }

  /** Persist the local record that this account upvoted a message. */
  markUpvoted(messageId: bigint): void {
    storeMyUpvote(messageId);
  }

  /**
   * Poll a submitted tx to a terminal state. Works cross-session from just the
   * persisted hash (the node client needs only a URL) — a resumed job that
   * already has a txHash lands here without re-proving.
   */
  async pollTx(
    txHashStr: string,
  ): Promise<{ state: "mined" | "pending" | "dropped" | "reverted"; error?: string }> {
    const { TxHash, TxStatus, TxExecutionResult } = await import("@aztec/stdlib/tx");
    const receipt = await this.node.getTxReceipt(TxHash.fromString(txHashStr));
    if (receipt.status === TxStatus.DROPPED) return { state: "dropped", error: receipt.error };
    if (receipt.status === TxStatus.PENDING) return { state: "pending" };
    // Mined (PROPOSED+). A mined tx can still have reverted in its public phase.
    if (receipt.executionResult === TxExecutionResult.REVERTED) {
      return { state: "reverted", error: receipt.error };
    }
    return { state: "mined" };
  }

  // ── OIDC claims (Google / Microsoft / Apple) ──────────────────────────

  private async proveOidc(provider: OidcProviderName, onPhase?: (p: VerifyPhase) => void) {
    onPhase?.("signin");
    const accountField = new Fr(this.account.toBigInt());
    const oidc = await startSignIn(this.deployment, accountField, provider);
    return proveOidcClaim(this.deployment, accountField, oidc, provider, onPhase);
  }

  private oidcClaimParts(provider: OidcProviderName, blob: Fr[]) {
    const verifier = AztecAddress.fromStringUnsafe(this.deployment.verifiers[provider]);
    const info = this.deployment.claims.find((c) => c.provider === provider);
    if (!info) throw new Error(`No ${provider} claim on this network`);
    return {
      claimType: BigInt(info.type),
      verifier,
      capsule: new Capsule(verifier, PROOF_CAPSULE_SLOT, blob, this.account),
    };
  }

  /**
   * The full OIDC-verification ceremony: provider sign-in bound to this
   * account, in-browser proof, sponsored claim tx with the proof in a capsule.
   */
  async verifyOidc(
    provider: OidcProviderName,
    onPhase?: (phase: VerifyPhase) => void,
  ): Promise<string> {
    const { blob, claimValue, label } = await this.proveOidc(provider, onPhase);
    const { claimType, verifier, capsule } = this.oidcClaimParts(provider, blob);
    await this.voice.methods
      .claim(this.account, claimType, claimValue, 0n)
      .send({ ...this.sponsoredOpts([verifier]), capsules: [capsule] });
    return label;
  }

  /** Claim-gated onboarding: prove a provider claim and register in one tx. */
  async registerWithOidc(
    name: string,
    provider: OidcProviderName,
    onPhase?: (phase: VerifyPhase) => void,
  ): Promise<string> {
    const { blob, claimValue, label } = await this.proveOidc(provider, onPhase);
    const { claimType, verifier, capsule } = this.oidcClaimParts(provider, blob);
    await this.voice.methods
      .register_with_claim(
        this.account,
        stringToFields(name, NAME_FIELDS),
        claimType,
        claimValue,
        0n,
      )
      .send({ ...this.sponsoredOpts([verifier]), capsules: [capsule] });
    return label;
  }

  // ── zkPassport claims (nationality = type 1, age18 = type 2) ──────────

  private zkPassportClaimParts(query: ZkPassportQuery, proof: ZkPassportProof) {
    const addr = this.deployment.verifiers.zkpassport;
    if (!addr) throw new Error("zkPassport verifier is not deployed on this network");
    const verifier = AztecAddress.fromStringUnsafe(addr);
    const info = this.deployment.claims.find((c) => c.kind === "zkpassport" && c.query === query);
    if (!info) throw new Error(`No zkpassport ${query} claim on this network`);
    const capsules = [new Capsule(verifier, PROOF_CAPSULE_SLOT, proof.blob, this.account)];
    // Country claims also ship the disclose preimage (slot 2) so the verifier can
    // recompute the disclose commitment + bind the revealed nationality.
    if (proof.discloseTail) {
      capsules.push(new Capsule(verifier, ZKP_DISCLOSE_SLOT, proof.discloseTail, this.account));
    }
    return { claimType: BigInt(info.type), verifier, capsules };
  }

  /**
   * Full passport-claim ceremony: `.gte("age",18)` / `.disclose("nationality")`
   * bound to this account, proved on the phone (the SDK returns a link via
   * `onUrl` for the QR), then a sponsored claim tx with the outer proof (+ the
   * disclose preimage, country only) in capsule(s).
   */
  async verifyZkPassport(
    query: ZkPassportQuery,
    onUrl: (url: string) => void,
    onPhase?: (phase: VerifyPhase) => void,
  ): Promise<string> {
    const { proveZkPassport } = await loadZkPassportClaim();
    const proof = await proveZkPassport(this.deployment, this.account, query, { onUrl, onPhase });
    const { claimType, verifier, capsules } = this.zkPassportClaimParts(query, proof);
    await this.voice.methods
      .claim(this.account, claimType, proof.claimValue, 0n)
      .send({ ...this.sponsoredOpts([verifier]), capsules });
    return proof.label;
  }

  /** Claim-gated onboarding via a passport claim, in one tx. */
  async registerWithZkPassport(
    name: string,
    query: ZkPassportQuery,
    onUrl: (url: string) => void,
    onPhase?: (phase: VerifyPhase) => void,
  ): Promise<string> {
    const { proveZkPassport } = await loadZkPassportClaim();
    const proof = await proveZkPassport(this.deployment, this.account, query, { onUrl, onPhase });
    const { claimType, verifier, capsules } = this.zkPassportClaimParts(query, proof);
    await this.voice.methods
      .register_with_claim(
        this.account,
        stringToFields(name, NAME_FIELDS),
        claimType,
        proof.claimValue,
        0n,
      )
      .send({ ...this.sponsoredOpts([verifier]), capsules });
    return proof.label;
  }

  // ── Ethereum claims ────────────────────────────────────────────────────

  /** Latest L1 block whose hash is anchored on the verifier (or null). */
  async latestAnchoredBlock(): Promise<bigint | null> {
    const { EthStateVerifierContract } = await loadEthStateVerifierContract();
    const { events } = await getPublicEvents<{
      block_number: bigint;
      hash_hi: bigint;
      hash_lo: bigint;
    }>(this.node, EthStateVerifierContract.events.BlockhashAnchored, {
      contractAddress: AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState),
    });
    if (events.length === 0) return null;
    return events.reduce((max, e) => (e.event.block_number > max ? e.event.block_number : max), 0n);
  }

  /**
   * Send a verified claim as a standalone `claim`, or — when `registerName` is
   * set — an atomic `register_with_claim` (claim-gated onboarding via ANY
   * claim). One code path so every claim works both after and at registration.
   */
  private async submitClaim(
    claimType: bigint,
    claimValue: Fr | bigint,
    scopeVerifiers: AztecAddress[],
    capsules: Capsule[],
    registerName?: string,
  ): Promise<void> {
    const opts = { ...this.sponsoredOpts(scopeVerifiers), capsules };
    if (registerName !== undefined) {
      await this.voice.methods
        .register_with_claim(
          this.account,
          stringToFields(registerName, NAME_FIELDS),
          claimType,
          claimValue,
          0n,
        )
        .send(opts);
    } else {
      await this.voice.methods.claim(this.account, claimType, claimValue, 0n).send(opts);
    }
  }

  /**
   * Prove the connected wallet holds ≥ `thresholdEth` whole ETH — an MPT
   * account proof against the latest trustlessly anchored L1 block. Pass
   * `registerName` to onboard with this claim in one tx.
   */
  async claimEthBalance(
    provider: Eip1193Provider,
    thresholdEth: bigint,
    onPhase?: (phase: VerifyPhase) => void,
    registerName?: string,
  ): Promise<void> {
    onPhase?.("sign");
    const binding = await signBinding(provider, this.account.toString());
    onPhase?.("proof");
    const anchoredBlock = await this.latestAnchoredBlock();
    if (anchoredBlock === null) throw new Error(ANCHOR_MISSING);
    const material = await buildBalanceProof(this.deployment.ethRpcUrl, binding, anchoredBlock);
    if (material.balanceWei < thresholdEth * 10n ** 18n) {
      throw new Error(
        `That wallet held ${material.balanceWei / 10n ** 18n} ETH at the anchored block — below the claimed ${thresholdEth}`,
      );
    }
    const verifier = AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState);
    onPhase?.("send");
    await this.submitClaim(
      this.claimTypeFor("eth-balance"),
      thresholdEth,
      [verifier],
      [
        new Capsule(verifier, PROOF_CAPSULE_SLOT, material.hintFields, this.account),
        new Capsule(verifier, HEADER_CAPSULE_SLOT, material.headerFields, this.account),
        ...(await nodeCapsules(verifier, this.account, ACCOUNT_NODE_SEP, material.accountNodes)),
      ],
      registerName,
    );
  }

  /**
   * Prove ownership of a `<label>.eth` name in the bound ENS registry (records
   * mapping slot 0) — a two-level MPT proof against the anchored L1 block. The
   * namehash is recomputed in-circuit, binding the display name to the record.
   */
  async claimEns(
    provider: Eip1193Provider,
    label: string,
    onPhase?: (phase: VerifyPhase) => void,
    registerName?: string,
  ): Promise<string> {
    onPhase?.("sign");
    const binding = await signBinding(provider, this.account.toString());
    onPhase?.("proof");
    const block = await this.latestAnchoredBlock();
    if (block === null) throw new Error(ANCHOR_MISSING);
    const ens = await buildEnsProof(
      this.deployment.ethRpcUrl,
      this.deployment.ensRegistry as `0x${string}`,
      `${label}.eth`,
      { blockNumber: block },
    );
    const header = await fetchHeaderRlp(this.deployment.ethRpcUrl, block);
    const verifier = AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState);
    onPhase?.("send");
    await this.submitClaim(
      this.claimTypeFor("ens"),
      packLabelField(label),
      [verifier],
      [
        new Capsule(verifier, ENS_ACCOUNT_CAPSULE_SLOT, ens.accountFields, this.account),
        new Capsule(
          verifier,
          ENS_STORAGE_CAPSULE_SLOT,
          [...binding.signatureFields, ...ens.storageFields],
          this.account,
        ),
        new Capsule(verifier, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), this.account),
        ...(await nodeCapsules(verifier, this.account, ACCOUNT_NODE_SEP, ens.accountNodes)),
        ...(await nodeCapsules(verifier, this.account, STORAGE_NODE_SEP, ens.storageNodes)),
      ],
      registerName,
    );
    return `${label}.eth`;
  }

  /**
   * Prove `balanceOf[you] >= threshold` for an ERC-20 (or `>= 1` for an ERC-721)
   * at `mappingSlot` — a token account proof + a balanceOf storage proof against
   * the anchored L1 block. `kind` picks the badge (erc20 / erc721); claim_value
   * is the token address, bound by the account proof.
   */
  async claimToken(
    provider: Eip1193Provider,
    token: string,
    mappingSlot: bigint,
    threshold: bigint,
    kind: "erc20" | "erc721",
    onPhase?: (phase: VerifyPhase) => void,
    registerName?: string,
  ): Promise<void> {
    onPhase?.("sign");
    const binding = await signBinding(provider, this.account.toString());
    onPhase?.("proof");
    const block = await this.latestAnchoredBlock();
    if (block === null) throw new Error(ANCHOR_MISSING);
    const tok = await buildTokenProof(
      this.deployment.ethRpcUrl,
      token as `0x${string}`,
      binding.address as `0x${string}`,
      mappingSlot,
      threshold,
      { blockNumber: block },
    );
    if (tok.balance < threshold) {
      throw new Error(`That wallet holds ${tok.balance} (below the claimed ${threshold})`);
    }
    const header = await fetchHeaderRlp(this.deployment.ethRpcUrl, block);
    const verifier = AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState);
    onPhase?.("send");
    await this.submitClaim(
      this.claimTypeFor(kind),
      new Fr(BigInt(token)),
      [verifier],
      [
        new Capsule(verifier, PROOF_CAPSULE_SLOT, [...binding.signatureFields, ...tok.accountFields], this.account),
        new Capsule(verifier, TOKEN_STORAGE_CAPSULE_SLOT, tok.storageFields, this.account),
        new Capsule(verifier, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), this.account),
        ...(await nodeCapsules(verifier, this.account, ACCOUNT_NODE_SEP, tok.accountNodes)),
        ...(await nodeCapsules(verifier, this.account, STORAGE_NODE_SEP, tok.storageNodes)),
      ],
      registerName,
    );
  }

  /**
   * Prove the connected wallet participated in the Aztec token sale — a storage
   * proof that the sale AuctionHook's `totalPurchased[you] > 0`, against the
   * anchored L1 block. The hook + slot are pinned in the verifier (set at
   * deploy), so this can't be forged against another contract; the badge is
   * binary ("participated"), not the amount. Pass `registerName` to onboard with
   * it in one tx.
   */
  async claimSaleParticipant(
    provider: Eip1193Provider,
    onPhase?: (phase: VerifyPhase) => void,
    registerName?: string,
  ): Promise<void> {
    onPhase?.("sign");
    const binding = await signBinding(provider, this.account.toString());
    onPhase?.("proof");
    const block = await this.latestAnchoredBlock();
    if (block === null) throw new Error(ANCHOR_MISSING);
    const tok = await buildTokenProof(
      this.deployment.ethRpcUrl,
      this.deployment.saleHook as `0x${string}`,
      binding.address as `0x${string}`,
      BigInt(this.deployment.saleSlot),
      1n, // any nonzero purchase counts as participation
      { blockNumber: block },
    );
    if (tok.balance < 1n) {
      throw new Error("That wallet didn't participate in the Aztec token sale");
    }
    const header = await fetchHeaderRlp(this.deployment.ethRpcUrl, block);
    const verifier = AztecAddress.fromStringUnsafe(this.deployment.verifiers.ethState);
    onPhase?.("send");
    await this.submitClaim(
      this.claimTypeFor("sale"),
      new Fr(1n), // passthrough participation marker (badge is binary)
      [verifier],
      [
        new Capsule(verifier, PROOF_CAPSULE_SLOT, [...binding.signatureFields, ...tok.accountFields], this.account),
        new Capsule(verifier, TOKEN_STORAGE_CAPSULE_SLOT, tok.storageFields, this.account),
        new Capsule(verifier, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), this.account),
        ...(await nodeCapsules(verifier, this.account, ACCOUNT_NODE_SEP, tok.accountNodes)),
        ...(await nodeCapsules(verifier, this.account, STORAGE_NODE_SEP, tok.storageNodes)),
      ],
      registerName,
    );
  }

  /**
   * Prove control of a GitHub-listed `ecdsa-sha2-nistp256` SSH key from a real
   * `ssh-keygen -Y sign -n voice` signature of "Voice binds 0x<account>". The
   * SshVerifier rebuilds the SSHSIG blob (H = sha512(message)) and checks the
   * P-256 signature + fingerprint in-circuit — no wallet, no browser proving.
   *
   * `username` becomes the on-chain badge (auditable, not proven): we pre-check
   * the proven key is actually listed at api.github.com/users/<username>/keys so
   * a typo'd or unlisted key fails here rather than minting an unverifiable
   * badge. Pass `registerName` to onboard with this claim in one tx.
   */
  async claimSsh(
    armoredSig: string,
    username: string,
    onPhase?: (phase: VerifyPhase) => void,
    registerName?: string,
  ): Promise<void> {
    const handle = username.trim().replace(/^@/, "");
    if (!handle) throw new Error("Enter your GitHub username");
    const parsed = parseSshSig(armoredSig);
    if (parsed.namespace !== SSH_NAMESPACE) {
      throw new Error(
        `That signature uses namespace "${parsed.namespace}" — re-run ssh-keygen with -n ${SSH_NAMESPACE}`,
      );
    }
    // Pack early so an over-long username fails before any network call.
    const claimValue = stringToFields(handle, 1)[0];

    onPhase?.("proof");
    await this.assertKeyListedOnGitHub(handle, parsed.pubkeyWire);

    // Route by key type: ecdsa-sha2-nistp256 → SshVerifier (15), ssh-ed25519 →
    // SshEd25519Verifier (16), ssh-rsa → SshRsaVerifier (18). All three surface
    // the same github.com/<user> badge.
    let kind: "ssh" | "ssh-ed25519" | "ssh-rsa";
    let verifierAddr: string;
    let capsuleData: Fr[];
    if (parsed.keyType === "ssh-ed25519") {
      [kind, verifierAddr, capsuleData] = [
        "ssh-ed25519",
        this.deployment.verifiers.sshEd25519,
        buildEd25519Capsule(parsed),
      ];
    } else if (parsed.keyType === "ssh-rsa") {
      if (!RSA_SUPPORTED_BITS.includes(parsed.modBits)) {
        throw new Error(
          `Your RSA key is ${parsed.modBits}-bit; only ${RSA_SUPPORTED_BITS.join("/")}-bit RSA is supported so far ` +
            `— use an ed25519 or ecdsa key, or ask for this size to be added`,
        );
      }
      [kind, verifierAddr, capsuleData] = [
        "ssh-rsa",
        this.deployment.verifiers.sshRsa,
        buildRsaCapsule(parsed),
      ];
    } else {
      [kind, verifierAddr, capsuleData] = ["ssh", this.deployment.verifiers.ssh, buildSshBlob(parsed)];
    }
    const verifier = AztecAddress.fromStringUnsafe(verifierAddr);
    onPhase?.("send");
    await this.submitClaim(
      this.claimTypeFor(kind),
      claimValue,
      [verifier],
      [new Capsule(verifier, SSH_CAPSULE_SLOT, capsuleData, this.account)],
      registerName,
    );
  }

  /** Public audit made proactive: the proven key's fingerprint must appear among
   * the user's GitHub keys. Checks BOTH `/keys` (authentication) and
   * `/ssh_signing_keys` (signing) — a key can be listed as either. Both endpoints
   * are CORS-friendly. A network/rate-limit failure only warns (the on-chain claim
   * is what counts, GitHub is the audit); a genuine no-match is a hard error that
   * shows the proven fingerprint so it's easy to compare with `ssh-keygen -lf`. */
  private async assertKeyListedOnGitHub(username: string, pubkeyWire: Buffer): Promise<void> {
    const want = sha256(new Uint8Array(pubkeyWire)); // "0x…" hex
    const fingerprint =
      "SHA256:" + Buffer.from(want.slice(2), "hex").toString("base64").replace(/=+$/, "");

    let anyReachable = false;
    let userMissing = false;
    const matches = (rows: { key?: string }[]) =>
      rows.some((k) => {
        const b64 = k.key?.trim().split(/\s+/)[1];
        if (!b64) return false;
        try {
          return sha256(new Uint8Array(Buffer.from(b64, "base64"))) === want;
        } catch {
          return false;
        }
      });

    const checks = await Promise.all(
      ["keys", "ssh_signing_keys"].map(async (endpoint) => {
        try {
          const res = await fetch(
            `https://api.github.com/users/${encodeURIComponent(username)}/${endpoint}`,
          );
          if (res.status === 404) {
            userMissing = true;
            return false;
          }
          if (!res.ok) return false;
          anyReachable = true;
          return matches(await res.json());
        } catch {
          return false;
        }
      }),
    );

    if (checks.some(Boolean)) return;
    if (userMissing) throw new Error(`No GitHub user “${username}”`);
    if (!anyReachable) {
      console.warn("Skipping GitHub key pre-check — couldn't reach api.github.com");
      return;
    }
    throw new Error(
      `The key you signed with (${fingerprint}) isn't listed on github.com/${username} ` +
        `— add it on GitHub (Settings → SSH and GPG keys), fix the username, or sign with a ` +
        `key that is listed (find a key's fingerprint with \`ssh-keygen -lf <key>.pub\`)`,
    );
  }

  // ── Top-up: bridge L1 Fee Juice → dB ──────────────────────────────────

  /**
   * Bridge `amountWei` of Fee Juice to Voice and mint dB for it. Self-paying —
   * works with 0 dB and an empty reserve. Returns the dB minted.
   */
  async topup(
    amountWei: bigint,
    onPhase?: (phase: VerifyPhase) => void,
    ethProvider?: Eip1193Provider,
  ): Promise<bigint> {
    onPhase?.("bridge");
    const deposit = await bridgeForTopup(
      this.deployment,
      this.node,
      this.voice.address,
      amountWei,
      ethProvider,
    );
    onPhase?.("wait");
    await waitForDeposit(this.deployment, this.node, deposit.messageHash);
    onPhase?.("mint");
    await this.voice.methods
      .topup(this.account, deposit.claimAmount, deposit.claimSecret, new Fr(deposit.messageLeafIndex))
      .send(this.sponsoredOpts());
    return deposit.claimAmount / BigInt(this.deployment.config.wei_per_db);
  }

  // ── Operator tooling ───────────────────────────────────────────────────

  /** Permissionless monitoring snapshot (dashboard; manual refresh only). */
  async getStats(): Promise<VoiceStats> {
    const { fetchStats } = await loadAdminClient();
    return fetchStats(this.deployment, this.wallet, this.voice, this.node, this.account);
  }

  /** Unlock admin actions with VOICE_ADMIN_SECRET; null when it's not the admin. */
  async unlockAdmin(secretHex: string): Promise<AdminClient | null> {
    const { AdminClient } = await loadAdminClient();
    return AdminClient.unlock(this.deployment, this.wallet, this.voice, this.node, secretHex);
  }

  // ── Posting / voting / collecting: see sendPost / sendUpvote / sendSweep,
  //    driven by the job queue (every write is a resumable job). ─────────────

  private async blockTimestamp(blockNumber: number): Promise<number | null> {
    const cached = this.blockTimestamps.get(blockNumber);
    if (cached !== undefined) return cached;
    try {
      const data = await this.node.getBlockData(BlockNumber(blockNumber));
      if (!data) return null;
      const ms = Number(data.header.globalVariables.timestamp) * 1000;
      this.blockTimestamps.set(blockNumber, ms);
      return ms;
    } catch {
      return null;
    }
  }

  /**
   * THE FEED — built entirely from public events, no server:
   * `Registered` events give pseudonym → display name, `MessagePosted` events
   * are the posts, `Upvoted` events aggregate into counts, `ClaimAttached`
   * events dress authors in badges.
   */
  async getFeed(knownProfile?: Profile | null): Promise<FeedPost[]> {
    const { VoiceContract } = await loadVoiceContract();
    const contractAddress = AztecAddress.fromStringUnsafe(this.deployment.contractAddress);

    const [registered, claims, posted, upvoted] = await Promise.all([
      getPublicEvents<{ pseudonym_id: bigint; name: bigint[] }>(
        this.node,
        VoiceContract.events.Registered,
        { contractAddress },
      ),
      this.fetchClaimEvents(),
      getPublicEvents<{
        pseudonym_id: bigint;
        message_id: bigint;
        parent_id: bigint;
        nonce: bigint;
        content: bigint[];
      }>(this.node, VoiceContract.events.MessagePosted, { contractAddress }),
      getPublicEvents<{
        message_id: bigint;
        attribution_types: bigint[];
        attribution_values: bigint[];
      }>(this.node, VoiceContract.events.Upvoted, { contractAddress }),
    ]);
    // Reuse the caller's profile when it has one — getProfile costs PXE
    // simulations, and the PXE runs jobs strictly one at a time.
    const profile = knownProfile !== undefined ? knownProfile : await this.getProfile();

    const names = new Map<string, string>();
    for (const e of registered.events) {
      names.set(e.event.pseudonym_id.toString(), fieldsToString(e.event.name));
    }

    const badges = new Map<string, BadgeInfo[]>();
    for (const e of claims.events) {
      if (e.event.claim_value === 0n) continue;
      const info = this.claimInfo(e.event.claim_type);
      const label = claimLabel(info, e.event.claim_value);
      if (!label) continue;
      const key = e.event.pseudonym_id.toString();
      const list = badges.get(key) ?? [];
      list.push({ type: e.event.claim_type, kind: info?.kind ?? "mock", label });
      badges.set(key, list);
    }

    const upvoteCounts = new Map<string, number>();
    // De-duped per message: the same badge flashed by many upvoters shows once.
    const attributionsByMessage = new Map<string, Set<string>>();
    for (const e of upvoted.events) {
      const key = e.event.message_id.toString();
      upvoteCounts.set(key, (upvoteCounts.get(key) ?? 0) + 1);
      const types = e.event.attribution_types ?? [];
      const values = e.event.attribution_values ?? [];
      for (let i = 0; i < types.length; i++) {
        if (types[i] === 0n || values[i] === 0n) continue;
        const label = claimLabel(this.claimInfo(types[i]), values[i]);
        if (!label) continue;
        const set = attributionsByMessage.get(key) ?? new Set<string>();
        set.add(label);
        attributionsByMessage.set(key, set);
      }
    }

    const myUpvotes = loadMyUpvotes();

    const posts: FeedPost[] = posted.events
      .map((e) => ({
        messageId: e.event.message_id,
        pseudonymId: e.event.pseudonym_id,
        // We always know our own handle from the profile — don't fall back to
        // "unknown" if our Registered event hasn't been fetched yet (event
        // queries can lag or cap as the network grows).
        author:
          profile !== null && e.event.pseudonym_id === profile.pseudonymId
            ? profile.name
            : (names.get(e.event.pseudonym_id.toString()) ?? "unknown"),
        authorBadges: badges.get(e.event.pseudonym_id.toString()) ?? [],
        content: fieldsToString(e.event.content),
        parentId: e.event.parent_id,
        nonce: e.event.nonce,
        upvotes: upvoteCounts.get(e.event.message_id.toString()) ?? 0,
        attributions: [...(attributionsByMessage.get(e.event.message_id.toString()) ?? [])],
        earnings: 0n,
        blockNumber: e.metadata.l2BlockNumber,
        timestamp: null as number | null,
        txHash: e.metadata.txHash.toString(),
        mine: profile !== null && e.event.pseudonym_id === profile.pseudonymId,
        upvotedByMe: myUpvotes.has(e.event.message_id.toString()),
      }))
      .sort((a, b) => b.blockNumber - a.blockNumber);

    // Wall-clock timestamps from block headers (cached) + uncollected pots for
    // the caller's own posts — all view calls, no fee.
    await Promise.all([
      ...posts.map(async (p) => {
        p.timestamp = await this.blockTimestamp(p.blockNumber);
      }),
      ...posts
        .filter((p) => p.mine && p.upvotes > 0)
        .map(async (p) => {
          const { result } = await this.voice.methods
            .get_earnings(p.messageId)
            .simulate({ from: this.account });
          p.earnings = BigInt(result.toString());
        }),
    ]);

    return posts;
  }
}
