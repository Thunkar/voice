/**
 * Action queue — the UI's transaction driver.
 *
 * Every write the user initiates (register, post, upvote, collect) becomes a
 * persisted **job**. Jobs run one-at-a-time in the background (which also
 * respects the PXE's serial-job constraint), so the UI never blocks: you can
 * keep scrolling, posting, and upvoting while proofs generate. Jobs survive
 * navigation and page refreshes/crashes and resume automatically:
 *
 *   - A job with no txHash (crashed before/ during proving) re-runs from its
 *     persisted intent. Because Aztec proving is one atomic PXE job whose
 *     staged note-spend is discarded on abort, nothing hit the chain — but we
 *     still guard every re-run with an on-chain idempotency check (did this
 *     already land?) so a lost txHash can never double-apply.
 *   - A job with a txHash (crashed after submit) skips re-proving and just
 *     polls the node receipt to completion — resumable from the hash alone.
 *
 * Progress is surfaced per job from the wallet's phase events (tx_progress);
 * cancellation is possible before submit (abort — never send) but not after
 * (the tx is on the network).
 */
import { Fr } from "@aztec/aztec.js/fields";

import type { VoiceClient } from "./voice_client.ts";
import { txProgress, type PhaseTiming, type TxPhase } from "./tx_progress.ts";
import { humanizeError } from "./errors.ts";

/**
 * `claim` and `topup` are the caller-driven kinds (see `track`): both run an
 * external ceremony — OAuth / phone / L1 wallet signatures — that the processor
 * can't replay, so they execute inline and only report progress here.
 */
export type JobKind = "register" | "post" | "upvote" | "sweep" | "claim" | "topup";

export type JobStatus =
  | "queued" // waiting for the processor
  | "working" // simulating/proving/submitting (no txHash yet)
  | "mining" // submitted, txHash known, awaiting inclusion
  | "done"
  | "failed"
  | "cancelled";

/** Intent params, serialized (bigints as decimal strings, Fr as hex). */
export interface JobIntent {
  // register
  name?: string;
  // post
  content?: string;
  parentId?: string;
  nonce?: string; // Fr hex — FIXED at enqueue so message_id is reproducible
  // upvote
  messageId?: string;
  /** Claims flashed with the upvote (≥1 required); bigints as decimal strings. */
  attributions?: { type: string; value: string }[];
  // collect: own-post nonces whose pots to fold into this action (post/upvote)
  // or collect in one tx (sweep). Amounts are re-read fresh at send time.
  sweepNonces?: string[];
}

export interface Job {
  id: string;
  kind: JobKind;
  /** Short human label, e.g. "Post", "Upvote". */
  label: string;
  /** One-line context, e.g. the post text or "@alice's post". */
  summary: string;
  intent: JobIntent;
  status: JobStatus;
  /** Live wallet phase while working (syncing/simulating/proving/sending). */
  phase?: TxPhase;
  /** Phase timing breakdowns for the tray's expandable detail. */
  phases?: PhaseTiming[];
  /**
   * A caller-driven job (claims + claim-gated registration): multi-step flows
   * with OAuth/signing/browser-proving that can't be auto-resumed like a plain
   * tx, so they run inline and just report progress here for tray visibility.
   * Not persisted, never picked up by the processor.
   */
  ephemeral?: boolean;
  /** Free-form phase label for ephemeral jobs (their phases aren't TxPhases). */
  phaseLabel?: string;
  /** Stepper position (0..STEPS-1) for an ephemeral job's pre-tx ceremony
   * phases, before its tx starts emitting real `phase` events. */
  step?: number;
  txHash?: string;
  error?: string;
  cancelRequested?: boolean;
  /** Transient-error retry count (in-memory; cleared on a successful step). */
  retries?: number;
  createdAt: number;
  updatedAt: number;
}

const POLL_INTERVAL_MS = 2000;
const DONE_LINGER_MS = 6000; // keep completed jobs in the tray briefly

/** A rejection/revert that means "the effect is already on-chain" — i.e. a
 * resumed job racing its own prior attempt. Idempotent → treat as success.
 * Collision-specific on purpose: a bare /nullifier/ also matches verifier
 * asserts like "Unexpected nullifier type", which would then be silently
 * reported as success instead of the real failure. */
function isIdempotentCollision(msg: string): boolean {
  return /dropped_duplicate|duplicate|nullifier collision|existing nullifier|already exists|already been/i.test(
    msg,
  );
}

/**
 * A transient error that a retry should clear — most importantly, after a
 * reload the PXE re-discovers the private ProfileNote asynchronously, so a
 * resumed post/upvote can briefly see "No profile registered" until the sync
 * catches up. Retry rather than fail.
 */
function isTransient(msg: string): boolean {
  return /no profile|not registered|still syncing|unable to find|not synced|fetch failed|network/i.test(
    msg,
  );
}

const MAX_TRANSIENT_RETRIES = 8;
const RETRY_DELAY_MS = 2500;

type Listener = () => void;

class JobQueue {
  private client: VoiceClient | null = null;
  private storageKey: string | null = null;
  private jobs: Job[] = [];
  /** Immutable projection of `jobs` handed to React. Rebuilt (new reference +
   * cloned entries) on every `emit`, so `useSyncExternalStore` actually
   * re-renders on each change — `jobs` itself is mutated in place, and a stable
   * reference would make React skip renders until some other state change
   * happened to fire (the bug where the tray only appeared once a job hit
   * "mining", on the next feed poll). */
  private snapshot: Job[] = [];
  private listeners = new Set<Listener>();
  private processing = false;
  private unsubscribeProgress: (() => void) | null = null;

  // ── React glue (useSyncExternalStore) ────────────────────────────────
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getSnapshot = (): Job[] => this.snapshot;

  private emit() {
    this.snapshot = this.jobs.map((j) => ({ ...j }));
    for (const l of this.listeners) l();
  }

  /**
   * Bind the queue to a connected client + account, load that account's
   * persisted jobs, and resume anything unfinished. Idempotent per account.
   */
  attach(client: VoiceClient, account: string): void {
    if (this.storageKey === `voice:jobs:${account}` && this.client) return;
    this.client = client;
    this.storageKey = `voice:jobs:${account}`;
    this.jobs = this.load();
    // Re-arm any job that was mid-flight when the page died. A "working" job's
    // txHash — if any — came from the wallet's "sending" progress event, which
    // fires BEFORE the node actually accepts the tx; the send never returned,
    // so that hash may be for a tx that was never submitted. Drop it and
    // restart from the intent (idempotency-guarded) rather than poll a phantom.
    for (const job of this.jobs) {
      if (job.status === "working" && !job.ephemeral) {
        job.status = "queued";
        job.txHash = undefined;
        job.retries = 0;
      }
    }
    this.emit();

    this.unsubscribeProgress?.();
    this.unsubscribeProgress = txProgress.subscribe((e) => {
      const job = this.jobs.find((j) => j.id === e.txId);
      if (!job) return;
      job.phase = e.phase;
      job.phases = e.phases;
      if (e.aztecTxHash && !job.txHash) job.txHash = e.aztecTxHash;
      this.persist();
      this.emit();
    });

    void this.pump();
  }

  detach(): void {
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = null;
    this.client = null;
    this.storageKey = null;
    this.jobs = [];
    this.emit();
  }

  // ── Enqueue ──────────────────────────────────────────────────────────
  enqueue(
    kind: JobKind,
    intent: JobIntent,
    label: string,
    summary: string,
  ): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.jobs.push({ id, kind, label, summary, intent, status: "queued", createdAt: now, updatedAt: now });
    this.persist();
    this.emit();
    void this.pump();
    return id;
  }

  /**
   * Register an inline (caller-driven) job so it shows in the tray. Unlike
   * `enqueue`, the queue does NOT run it — the caller drives an
   * OAuth/signing/proving flow and reports progress through the returned
   * handle. Ephemeral: not persisted, not resumed, never picked by the pump.
   */
  track(
    kind: JobKind,
    label: string,
    summary: string,
  ): {
    id: string;
    setPhase: (phaseLabel: string, step?: number) => void;
    done: () => void;
    fail: (error: string) => void;
  } {
    const id = crypto.randomUUID();
    const now = Date.now();
    const job: Job = {
      id,
      kind,
      label,
      summary,
      intent: {},
      status: "working",
      ephemeral: true,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.push(job);
    this.emit();
    return {
      id,
      // Pre-tx ceremony phases report here (`step` moves the stepper). Once the
      // claim's tx starts, the wallet's real `phase` events take over (via
      // txProgress.runWithTxId(id, …) → the attach() subscription sets job.phase).
      setPhase: (phaseLabel: string, step?: number) => {
        job.phaseLabel = phaseLabel;
        if (step !== undefined) job.step = step;
        job.updatedAt = Date.now();
        this.emit();
      },
      done: () => {
        this.setStatus(job, "done", { phaseLabel: undefined });
        setTimeout(() => {
          if (this.jobs.find((j) => j.id === id)?.status === "done") this.dismiss(id);
        }, DONE_LINGER_MS);
      },
      fail: (error: string) => this.setStatus(job, "failed", { error }),
    };
  }

  /**
   * Cancel a job. Before submit (no txHash): abort — the job never sends.
   * After submit: not possible (the tx is on the network); returns false.
   */
  cancel(id: string): boolean {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return false;
    if (job.txHash || job.status === "mining") return false;
    if (job.status === "queued") {
      job.status = "cancelled";
      job.updatedAt = Date.now();
    } else {
      // Working: can't interrupt the in-flight proof, but flag it so the
      // processor discards the result instead of submitting.
      job.cancelRequested = true;
    }
    this.persist();
    this.emit();
    return true;
  }

  /** Dismiss a terminal job from the tray (and storage). */
  dismiss(id: string): void {
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.persist();
    this.emit();
  }

  /**
   * Retry a failed job from its intent. Inline-tracked kinds (claim/topup) have
   * no intent to re-run from — their ceremony lives in the component that started
   * it — so they're not retryable here; the tray offers dismiss only, and this
   * refuses rather than handing the processor a job whose `send` throws.
   */
  retry(id: string): void {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.status !== "failed" || job.ephemeral) return;
    job.status = "queued";
    job.error = undefined;
    job.txHash = undefined;
    job.cancelRequested = false;
    job.updatedAt = Date.now();
    this.persist();
    this.emit();
    void this.pump();
  }

  /** Not-yet-mined post/upvote jobs, for optimistic feed rendering. */
  pendingActions(): Job[] {
    return this.jobs.filter(
      (j) => (j.kind === "post" || j.kind === "upvote") && (j.status === "queued" || j.status === "working" || j.status === "mining"),
    );
  }

  // ── The processor: FIFO, one at a time ───────────────────────────────
  private async pump(): Promise<void> {
    if (this.processing || !this.client) return;
    this.processing = true;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const job = this.jobs.find(
          (j) => j.status === "queued" || j.status === "mining",
        );
        if (!job) break;
        await this.run(job);
      }
    } finally {
      this.processing = false;
    }
  }

  private setStatus(job: Job, status: JobStatus, extra?: Partial<Job>) {
    job.status = status;
    job.updatedAt = Date.now();
    Object.assign(job, extra);
    this.persist();
    this.emit();
  }

  private async run(job: Job): Promise<void> {
    const client = this.client;
    if (!client) return;

    // Resume path: already submitted → just poll the receipt.
    if (job.txHash && job.status === "mining") {
      await this.pollToCompletion(job, client);
      return;
    }

    // Cancelled before it started.
    if (job.cancelRequested && !job.txHash) {
      this.setStatus(job, "cancelled");
      return;
    }

    try {
      // Idempotency: did this action already land (e.g. a lost txHash)?
      if (await this.alreadyLanded(job, client)) {
        this.finishDone(job, client);
        return;
      }

      this.setStatus(job, "working", { phase: "syncing" });
      const txHash = await this.send(job, client);

      // If cancellation was requested during proving, we still submitted (the
      // send is atomic) — honor the intent rather than lie. Fall through.
      job.cancelRequested = false;
      job.retries = 0;
      this.setStatus(job, "mining", { txHash });
      await this.pollToCompletion(job, client);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A duplicate nullifier / "already exists" means the effect is already
      // on-chain (a racing resubmit) — treat as success, not failure.
      if (isIdempotentCollision(msg)) {
        this.finishDone(job, client);
        return;
      }
      // Transient (e.g. the PXE still re-syncing the profile note after a
      // reload) — wait and re-queue, up to a bound, rather than fail.
      if (isTransient(msg) && (job.retries ?? 0) < MAX_TRANSIENT_RETRIES) {
        job.retries = (job.retries ?? 0) + 1;
        this.setStatus(job, "queued", { phase: undefined });
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        return; // the pump loop re-selects this queued job
      }
      this.setStatus(job, "failed", { error: humanizeError(err) });
    }
  }

  private async pollToCompletion(job: Job, client: VoiceClient): Promise<void> {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { state, error } = await client.pollTx(job.txHash!);
      if (state === "mined") {
        this.finishDone(job, client);
        return;
      }
      if (state === "reverted") {
        // A resumed job that already landed can re-submit and revert with an
        // idempotency assert ("Message already exists" / duplicate nullifier) —
        // that's success, the effect is on-chain.
        if (error && isIdempotentCollision(error)) {
          this.finishDone(job, client);
          return;
        }
        this.setStatus(job, "failed", { error: error ? humanizeError(error) : "Transaction reverted" });
        return;
      }
      if (state === "dropped") {
        // The mempool dropped it — re-run from intent (idempotency-guarded).
        this.setStatus(job, "queued", { txHash: undefined });
        return;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  }

  private finishDone(job: Job, client: VoiceClient) {
    if (job.kind === "upvote" && job.intent.messageId) {
      client.markUpvoted(BigInt(job.intent.messageId));
    }
    this.setStatus(job, "done", { phase: "complete" });
    // Auto-dismiss after a short linger so the tray doesn't accrete.
    setTimeout(() => {
      if (this.jobs.find((j) => j.id === job.id)?.status === "done") this.dismiss(job.id);
    }, DONE_LINGER_MS);
  }

  private async alreadyLanded(job: Job, client: VoiceClient): Promise<boolean> {
    switch (job.kind) {
      case "register":
        return client.isRegistered();
      case "post": {
        const messageId = await client.computeMessageId(Fr.fromString(job.intent.nonce!));
        job.intent.messageId = messageId.toString(); // cache for optimistic feed
        return (await client.getAuthor(messageId)) !== 0n;
      }
      case "sweep":
        // All targeted pots already drained → nothing to collect → treat as done.
        return (
          (await client.pendingPots((job.intent.sweepNonces ?? []).map(BigInt))).length === 0
        );
      case "upvote":
        // No direct view for "did I upvote"; rely on the nullifier-collision
        // path in run(). Only gate on the message existing.
        return false;
      case "claim":
      case "topup":
        // Ephemeral (inline-tracked) — never reaches the processor.
        return false;
    }
  }

  private send(job: Job, client: VoiceClient): Promise<string> {
    switch (job.kind) {
      case "register":
        return client.sendRegister(job.intent.name!, job.id);
      case "post":
        return client.sendPost(
          job.intent.content!,
          BigInt(job.intent.parentId ?? "0"),
          Fr.fromString(job.intent.nonce!),
          job.id,
          (job.intent.sweepNonces ?? []).map(BigInt),
        );
      case "upvote":
        return client.sendUpvote(
          BigInt(job.intent.messageId!),
          (job.intent.attributions ?? []).map((a) => ({ type: BigInt(a.type), value: BigInt(a.value) })),
          job.id,
          (job.intent.sweepNonces ?? []).map(BigInt),
        );
      case "sweep":
        return client.sendSweep((job.intent.sweepNonces ?? []).map(BigInt), job.id);
      case "claim":
      case "topup":
        // Ephemeral (inline-tracked) — the caller drives it, never the processor.
        throw new Error(`${job.kind} jobs are inline-tracked, not sent by the queue`);
    }
  }

  // ── Persistence ──────────────────────────────────────────────────────
  private load(): Job[] {
    if (!this.storageKey) return [];
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return [];
      return JSON.parse(raw) as Job[];
    } catch {
      return [];
    }
  }

  private persist(): void {
    if (!this.storageKey) return;
    try {
      // Persist only what must survive a reload: in-flight jobs (to resume) and
      // recent failures (to offer retry). done/cancelled are terminal and
      // shouldn't reappear next session.
      const durable = this.jobs.filter(
        (j) =>
          !j.ephemeral &&
          (j.status === "queued" ||
            j.status === "working" ||
            j.status === "mining" ||
            (j.status === "failed" && Date.now() - j.updatedAt < 24 * 3600_000)),
      );
      localStorage.setItem(this.storageKey, JSON.stringify(durable));
    } catch {
      /* storage full / unavailable — degrade to session-only */
    }
  }
}

/** Singleton — one queue per tab, shared across the component tree. */
export const jobQueue = new JobQueue();
