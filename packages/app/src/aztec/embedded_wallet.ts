/**
 * VoiceEmbeddedWallet — `@aztec/wallets`' EmbeddedWallet with a `sendTx`
 * override that reports transaction progress as discrete phases.
 *
 * The extension pattern is aztec-kit's (packages/embedded-wallet): the base
 * `sendTx` is one opaque promise, so we reimplement its body — sync →
 * simulate → prove → send → (mine) — and emit a `TxProgressEvent` at each
 * boundary, with the per-circuit witgen/proving timings the PXE hands back.
 *
 * We also override `create` to back the PXE + wallet stores with
 * **sqlite-opfs** (aztec-kit's default) instead of the base class's IndexedDB:
 * IndexedDB proved flaky syncing a real network's larger state. OPFS SQLite is
 * origin-keyed (scheme+host+**port**) — see the strictPort pin in vite.config.
 * Its sync-access worker needs SharedArrayBuffer, which our COOP/COEP already
 * grants (same isolation bb.js proving needs).
 *
 * Two things the job queue relies on here:
 *   - the emitted `txId` is taken from `txProgress.takeTxId()` when the queue
 *     wrapped this send in `runWithTxId`, so progress maps back to the job;
 *   - the L2 `txHash` is emitted from the "sending" phase onward (captured
 *     before the node submit), which the queue persists to resume across
 *     crashes.
 */
import { collectOffchainEffects, TxStatus, type ExecutionPayload } from "@aztec/stdlib/tx";
import { GasSettings } from "@aztec/stdlib/gas";
import {
  NO_WAIT,
  extractOffchainOutput,
  type InteractionWaitOptions,
  type SendReturn,
} from "@aztec/aztec.js/contracts";
import { getGasLimits } from "@aztec/wallet-sdk/base-wallet";
import { createAztecNodeClient, waitForTx, type AztecNode } from "@aztec/aztec.js/node";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import type { SendOptions } from "@aztec/aztec.js/wallet";
import { CallAuthorizationRequest } from "@aztec/aztec.js/authorization";
import {
  EmbeddedWallet as EmbeddedWalletBase,
  type EmbeddedWalletOptions,
} from "@aztec/wallets/embedded";
import { AztecSQLiteOPFSStore } from "@aztec/kv-store/sqlite-opfs";
import type { AztecAsyncKVStore } from "@aztec/kv-store";
import { createLogger } from "@aztec/foundation/log";

import { txProgress, type PhaseTiming, type TxProgressEvent } from "./tx_progress.ts";

export class VoiceEmbeddedWallet extends EmbeddedWalletBase {
  /** Persistent walletDB store (sqlite-opfs). The SDK's `stop()` closes the PXE
   * store but not this one, so we close it ourselves to release the OPFS lock. */
  #walletStore?: AztecAsyncKVStore;

  /**
   * Open the PXE + walletDB stores on sqlite-opfs (persistent). Ephemeral mode
   * (tests) keeps the base in-memory defaults. Mirrors aztec-kit's approach,
   * minus its at-rest encryption + inspector extras.
   */
  static override async create<T extends EmbeddedWalletBase = VoiceEmbeddedWallet>(
    nodeOrUrl: string | AztecNode,
    options: EmbeddedWalletOptions = {},
  ): Promise<T> {
    const node = typeof nodeOrUrl === "string" ? createAztecNodeClient(nodeOrUrl) : nodeOrUrl;
    if (options.ephemeral) return super.create<T>(node, options);

    const log = options.logger ?? createLogger("embedded-wallet");
    const { rollupAddress } = await node.getL1ContractAddresses();
    const rollup = rollupAddress.toString();
    // Names are rollup-keyed so switching network can't cross the stores.
    const pxeStore =
      (options.pxe?.store as AztecAsyncKVStore | undefined) ??
      (await AztecSQLiteOPFSStore.open(
        log.createChild("pxe:data"),
        `voice_pxe_${rollup}`,
        false,
        `.voice-kv-pxe-${rollup}`,
      ));
    let walletStore: AztecAsyncKVStore;
    try {
      walletStore =
        (options.walletDb?.store as AztecAsyncKVStore | undefined) ??
        (await AztecSQLiteOPFSStore.open(
          log.createChild("wallet:data"),
          `voice_wallet_${rollup}`,
          false,
          `.voice-kv-wallet-${rollup}`,
        ));
    } catch (err) {
      // Don't leak the PXE store's OPFS lock if the wallet store fails to open.
      if (!options.pxe?.store) await pxeStore.close().catch(() => {});
      throw err;
    }

    const wallet = await super.create<T>(node, {
      ...options,
      logger: log,
      pxe: { ...options.pxe, store: pxeStore },
      walletDb: { ...options.walletDb, store: walletStore },
    });
    (wallet as unknown as VoiceEmbeddedWallet).#walletStore = walletStore;
    return wallet;
  }

  override async stop(): Promise<void> {
    await super.stop();
    await this.#walletStore?.close().catch(() => {});
  }

  /**
   * Is `address` already registered in this PXE's (persistent) store?
   *
   * One small read from the sqlite-opfs `contracts_instances` map — no node
   * round-trip, no artifact work. Lets a warm start skip the whole registration
   * path per contract: the artifact chunk fetch, `loadContractArtifact` over
   * multi-MB JSON, the class-id hashing inside `registerContractClass`, and the
   * store write.
   *
   * An instance in the store implies its class artifact is too:
   * `BaseWallet.registerContract` writes the class *before* the instance, so
   * there's no window where the instance is visible without it.
   *
   * Deliberately NOT `wallet.getContractMetadata(address)`, which looks cheap
   * but isn't: it costs two node round-trips per address (`getContract` plus a
   * nullifier-membership witness for the initialization status) — exactly what
   * we're trying to avoid on startup.
   */
  async hasContract(address: AztecAddress): Promise<boolean> {
    return (await this.pxe.getContractInstance(address)) !== undefined;
  }

  override async sendTx<W extends InteractionWaitOptions = undefined>(
    executionPayload: ExecutionPayload,
    opts: SendOptions<W>,
  ): Promise<SendReturn<W>> {
    const txId = txProgress.takeTxId() ?? crypto.randomUUID();
    const startTime = Date.now();
    const phases: PhaseTiming[] = [];

    const fnName = executionPayload.calls?.[0]?.name ?? "Transaction";
    const label = fnName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    // Captured as soon as the proven tx hash is known (before the node submit)
    // and carried onto every later emit, so mining/complete/error all surface
    // it — including when `sendTx` itself throws.
    let aztecTxHash: string | undefined;
    const emit = (phase: TxProgressEvent["phase"], extra?: Partial<TxProgressEvent>) => {
      txProgress.emit({
        txId,
        label,
        phase,
        startTime,
        phaseStartTime: Date.now(),
        phases: [...phases],
        ...(aztecTxHash ? { aztecTxHash } : {}),
        ...extra,
      });
    };

    try {
      emit("syncing");
      const syncStart = Date.now();
      await this.pxe.sync();
      phases.push({ name: "Sync", duration: Date.now() - syncStart, color: "#90caf9" });

      const feeOptions = await this.completeFeeOptions({
        from: opts.from,
        feePayer: executionPayload.feePayer,
        gasSettings: opts.fee?.gasSettings,
        forEstimation: true,
      });

      emit("simulating");
      const simStart = Date.now();
      const simulationResult = await this.simulateViaEntrypoint(executionPayload, {
        from: opts.from,
        feeOptions,
        additionalScopes: opts.additionalScopes,
        skipTxValidation: true,
        skipFeeEnforcement: true,
        sendMessagesAs: opts.sendMessagesAs,
      });
      const simElapsed = Date.now() - simStart;
      const offchainEffects = collectOffchainEffects(simulationResult.privateExecutionResult);
      const authWitStart = Date.now();
      const authWitnesses = await Promise.all(
        offchainEffects.map(async (effect) => {
          try {
            const authRequest = await CallAuthorizationRequest.fromFields(effect.data);
            return this.createAuthWit(authRequest.onBehalfOf, {
              consumer: effect.contractAddress,
              innerHash: authRequest.innerHash,
            });
          } catch {
            return undefined;
          }
        }),
      );
      const authWitDuration = Date.now() - authWitStart;
      for (const wit of authWitnesses) {
        if (wit) executionPayload.authWitnesses.push(wit);
      }
      const simStats = simulationResult.stats;
      const breakdown: Array<{ label: string; duration: number }> = [];
      if (simStats?.timings) {
        const t = simStats.timings;
        const prepareDuration = simElapsed - t.total;
        if (prepareDuration > 10) breakdown.push({ label: "Prepare", duration: prepareDuration });
        if (t.perFunction.length > 0) {
          const witgenTotal = t.perFunction.reduce((sum, fn) => sum + fn.time, 0);
          breakdown.push({ label: "Private execution", duration: witgenTotal });
          for (const fn of t.perFunction) {
            breakdown.push({
              label: `  ${fn.functionName.split(":").pop() || fn.functionName}`,
              duration: fn.time,
            });
          }
        }
        if (t.publicSimulation)
          breakdown.push({ label: "Public simulation", duration: t.publicSimulation });
        if (t.unaccounted > 0) breakdown.push({ label: "Other", duration: t.unaccounted });
      }
      if (authWitDuration > 0) breakdown.push({ label: "Auth witnesses", duration: authWitDuration });
      phases.push({
        name: "Simulation",
        duration: simElapsed + authWitDuration,
        color: "#ce93d8",
        ...(breakdown.length > 0 && { breakdown }),
      });

      emit("proving");
      const provingStart = Date.now();
      const maxTxGasLimits = await this.getMaxTxGasLimits();
      const estimated = getGasLimits(
        simulationResult.gasUsed,
        maxTxGasLimits,
        this.estimatedGasPadding,
      );
      const gasSettings = GasSettings.from({
        ...opts.fee?.gasSettings,
        maxFeesPerGas: feeOptions.gasSettings.maxFeesPerGas,
        maxPriorityFeesPerGas: feeOptions.gasSettings.maxPriorityFeesPerGas,
        gasLimits: opts.fee?.gasSettings?.gasLimits ?? estimated.gasLimits,
        teardownGasLimits: opts.fee?.gasSettings?.teardownGasLimits ?? estimated.teardownGasLimits,
      });
      const txRequest = await this.createTxExecutionRequestFromPayloadAndFee(
        executionPayload,
        opts.from,
        { ...feeOptions, gasSettings },
      );
      const provenTx = await this.pxe.proveTx(txRequest, {
        scopes: this.scopesFrom(opts.from, opts.additionalScopes),
        senderForTags: this.senderForTagsFrom(opts.from, opts.sendMessagesAs),
      });
      const provingDuration = Date.now() - provingStart;
      const stats = provenTx.stats;
      if (stats?.timings?.perFunction && stats.timings.perFunction.length > 0) {
        const t = stats.timings;
        const witgenTotal = t.perFunction.reduce(
          (sum: number, fn: { time: number }) => sum + fn.time,
          0,
        );
        phases.push({
          name: "Witgen",
          duration: witgenTotal,
          color: "#ffb74d",
          breakdown: t.perFunction.map((fn: { functionName: string; time: number }) => ({
            label: fn.functionName.split(":").pop() || fn.functionName,
            duration: fn.time,
          })),
        });
        if (t.proving && t.proving > 0)
          phases.push({ name: "Proving", duration: t.proving, color: "#f48fb1" });
      } else {
        phases.push({ name: "Proving", duration: provingDuration, color: "#f48fb1" });
      }

      const offchainOutput = extractOffchainOutput(
        provenTx.getOffchainEffects(),
        provenTx.publicInputs.constants.anchorBlockHeader.globalVariables.timestamp,
      );

      const tx = await provenTx.toTx();
      const txHash = tx.getTxHash();
      aztecTxHash = txHash.toString();
      emit("sending");
      const sendingStart = Date.now();
      if (await this.aztecNode.getTxEffect(txHash)) {
        throw new Error(`A settled tx with equal hash ${txHash.toString()} exists.`);
      }
      await this.aztecNode.sendTx(tx);
      phases.push({ name: "Sending", duration: Date.now() - sendingStart, color: "#2196f3" });

      if (opts.wait === NO_WAIT) {
        emit("complete");
        return { txHash, ...offchainOutput } as unknown as SendReturn<W>;
      }

      emit("mining");
      const miningStart = Date.now();
      const waitOpts = typeof opts.wait === "object" ? opts.wait : undefined;
      const receipt = await waitForTx(this.aztecNode, txHash, {
        ...waitOpts,
        waitForStatus: TxStatus.PROPOSED,
      });
      phases.push({ name: "Mining", duration: Date.now() - miningStart, color: "#4caf50" });

      emit("complete");
      return { receipt, ...offchainOutput } as unknown as SendReturn<W>;
    } catch (err) {
      emit("error", { error: err instanceof Error ? err.message : "Transaction failed" });
      throw err;
    }
  }
}
