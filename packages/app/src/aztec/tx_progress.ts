/**
 * Transaction progress tracking — the phase-event system the (extended)
 * EmbeddedWallet emits from and the job queue / job tray listen to.
 *
 * Ported from aztec-kit's embedded-wallet (`tx-progress.ts`): the wallet's
 * `sendTx` override emits a `TxProgressEvent` at each lifecycle boundary
 * (syncing → simulating → proving → sending → mining → complete/error), each
 * carrying cumulative `phases` with timing breakdowns. The Aztec L2 tx hash is
 * attached from the `sending` phase onward — which is exactly the handle the
 * job queue persists so a crashed action can be resumed by polling the node.
 */

export type TxPhase =
  | "syncing"
  | "simulating"
  | "proving"
  | "sending"
  | "mining"
  | "complete"
  | "error";

export interface PhaseTiming {
  name: string;
  duration: number;
  color: string;
  breakdown?: Array<{ label: string; duration: number }>;
  details?: string[];
}

export interface TxProgressEvent {
  /** Correlates every emit of one send() call. The job queue sets this to the
   * job id (via `runWithTxId`) so progress maps back to the persisted job. */
  txId: string;
  label: string;
  phase: TxPhase;
  startTime: number;
  phaseStartTime: number;
  phases: PhaseTiming[];
  error?: string;
  /** The Aztec L2 tx hash — available from the "sending" phase onward. */
  aztecTxHash?: string;
}

type TxProgressListener = (event: TxProgressEvent) => void;

class TxProgressEmitter {
  private listeners = new Set<TxProgressListener>();
  /**
   * When set (via `runWithTxId`), the wallet's next `sendTx` uses this id
   * instead of a random one — so the job queue can correlate progress with the
   * job it's running. Consumed on first read to avoid leaking across sends.
   */
  private pendingTxId: string | null = null;

  subscribe(listener: TxProgressListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: TxProgressEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Run `fn` (a wallet send) tagging its progress events with `txId`. */
  async runWithTxId<T>(txId: string, fn: () => Promise<T>): Promise<T> {
    this.pendingTxId = txId;
    try {
      return await fn();
    } finally {
      this.pendingTxId = null;
    }
  }

  /** The wallet calls this to get the id for the send it's about to run. */
  takeTxId(): string | null {
    const id = this.pendingTxId;
    this.pendingTxId = null;
    return id;
  }
}

export const txProgress = new TxProgressEmitter();
