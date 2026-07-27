import { useState, useSyncExternalStore } from "react";

import { jobQueue, type Job, type JobStatus } from "../aztec/job_queue.ts";
import type { TxPhase } from "../aztec/tx_progress.ts";
import * as css from "./JobTray.css.ts";

/** The lifecycle steps we render as a stepper, in order. */
const STEPS: Array<{ key: TxPhase | "queued"; label: string }> = [
  { key: "queued", label: "queued" },
  { key: "syncing", label: "sync" },
  { key: "simulating", label: "simulate" },
  { key: "proving", label: "prove" },
  { key: "sending", label: "submit" },
  { key: "mining", label: "mine" },
  { key: "complete", label: "done" },
];

function stepIndex(job: Job): number {
  if (job.status === "done") return STEPS.length - 1;
  if (job.status === "queued") return 0;
  if (job.status === "mining" && !job.phase) return 5;
  const i = STEPS.findIndex((s) => s.key === job.phase);
  if (i >= 0) return i; // real tx phase (incl. a claim's tx via runWithTxId)
  if (job.step !== undefined) return job.step; // ephemeral job's pre-tx ceremony
  return job.status === "working" ? 1 : 0;
}

const STATUS_TONE: Record<JobStatus, string> = {
  queued: css.toneMuted,
  working: css.toneActive,
  mining: css.toneActive,
  done: css.toneOk,
  failed: css.toneError,
  cancelled: css.toneMuted,
};

function fmt(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function JobRow({ job }: { job: Job }) {
  const [open, setOpen] = useState(false);
  const active = job.status === "working" || job.status === "mining";
  const idx = stepIndex(job);
  const cancellable = (job.status === "queued" || job.status === "working") && !job.txHash;

  return (
    <div className={css.job} data-testid="job">
      <div className={css.jobHead}>
        <span className={STATUS_TONE[job.status]}>
          {job.status === "done"
            ? "✓"
            : job.status === "failed"
              ? "✕"
              : job.status === "cancelled"
                ? "⊘"
                : active
                  ? "●"
                  : "○"}
        </span>
        <span className={css.jobLabel}>{job.label}</span>
        <span className={css.jobSummary} title={job.summary}>
          {job.summary}
        </span>
        {job.phases && job.phases.length > 0 && (
          <button className={css.detailToggle} onClick={() => setOpen(!open)} aria-label="phase timings">
            {open ? "▾" : "▸"}
          </button>
        )}
        {cancellable && (
          <button
            className={css.iconButton}
            onClick={() => jobQueue.cancel(job.id)}
            title="Cancel (before it's sent)"
            data-testid="job-cancel"
          >
            cancel
          </button>
        )}
        {job.status === "failed" && (
          <>
            {/* Inline-tracked kinds (claim/topup) can't be re-run from the queue —
                their ceremony lives in the component that started it. */}
            {!job.ephemeral && (
              <button className={css.iconButton} onClick={() => jobQueue.retry(job.id)} data-testid="job-retry">
                retry
              </button>
            )}
            <button className={css.iconButton} onClick={() => jobQueue.dismiss(job.id)}>
              dismiss
            </button>
          </>
        )}
      </div>

      {job.status !== "failed" && job.status !== "cancelled" ? (
        <div className={css.stepper} aria-label={`phase: ${job.phase ?? job.status}`}>
          {STEPS.map((s, i) => (
            <span
              key={s.key}
              className={`${css.step} ${i < idx ? css.stepDone : i === idx && active ? css.stepActive : i === idx ? css.stepDone : css.stepTodo}`}
              title={s.label}
            />
          ))}
          <span className={css.stepLabel}>
            {job.status === "done"
              ? "done"
              : // real tx phase wins; else the ephemeral ceremony label
                job.phase
                ? (STEPS[idx]?.label ?? job.status)
                : (job.phaseLabel ?? STEPS[idx]?.label ?? job.status)}
          </span>
        </div>
      ) : (
        <div className={css.errorLine}>{job.error ?? (job.status === "cancelled" ? "cancelled" : "failed")}</div>
      )}

      {open && job.phases && (
        <div className={css.timings}>
          {job.phases.map((p, i) => (
            <div key={i} className={css.timingRow}>
              <span className={css.timingName}>{p.name}</span>
              <span className={css.timingDur}>{fmt(p.duration)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The action tray — a corner panel showing every in-flight (and just-finished)
 * transaction the user kicked off. Driven entirely by the job queue, so it
 * survives navigation and shows progress while the UI stays interactive.
 */
export function JobTray() {
  const jobs = useSyncExternalStore(jobQueue.subscribe, jobQueue.getSnapshot);
  const [collapsed, setCollapsed] = useState(false);

  const visible = jobs.filter((j) => j.status !== "cancelled");
  if (visible.length === 0) return null;

  const activeCount = visible.filter((j) => j.status === "working" || j.status === "mining" || j.status === "queued").length;

  return (
    <div className={css.tray} data-testid="job-tray">
      <button className={css.trayHead} onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed}>
        <span className={css.trayTitle}>
          {activeCount > 0 ? `${activeCount} in progress` : "activity"}
        </span>
        <span className={css.trayChevron}>{collapsed ? "▴" : "▾"}</span>
      </button>
      {!collapsed && (
        <div className={css.trayBody}>
          {visible.map((job) => (
            <JobRow key={job.id} job={job} />
          ))}
        </div>
      )}
    </div>
  );
}
