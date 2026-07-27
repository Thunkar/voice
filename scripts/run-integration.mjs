#!/usr/bin/env node
/**
 * Integration-suite runner with per-file reruns.
 *
 * Each test file in `test/integration` stands up its OWN in-process Aztec
 * network (`setupLocalNetwork` → a private anvil on an ephemeral port), and
 * `fileParallelism: false` runs them one at a time. So a file is a completely
 * self-contained unit: rerunning one is both cheap (~30-120s, versus ~20min for
 * the suite) and side-effect free — nothing carries over between files.
 *
 * That matters because the local network has races we cannot fix from this
 * repo. Its AutomineSequencer owns L1 time and warps it to slot boundaries as
 * it builds, and it synthetically settles epochs; under CI-runner load that
 * surfaces as transient, file-fatal errors in `beforeAll`:
 *
 *   - "Invalid tx: Invalid expiration timestamp" — chain time jumped past the
 *     tx's anchor-block-derived expiry while it was being simulated/proven.
 *   - "Reference block ... not found ... possibly a reorg has occurred" — an
 *     unproven checkpoint was pruned out from under a cached anchor block.
 *
 * Both are one-shot: the reran file builds fresh state against a fresh network.
 * Note this is NOT a substitute for fixing real races on our side — the L1
 * nonce collisions that used to dominate these failures were a genuine bug and
 * are fixed at the source (see LOCAL_L1_FUNDER_KEY in scripts/networks.ts).
 * This only absorbs the devnet's own nondeterminism.
 *
 * Reruns are deliberately loud: every retried file is printed and emitted as a
 * GitHub `::warning::` annotation, so a file that is quietly flaking every run
 * still shows up on the job summary instead of hiding behind a green check. A
 * file that fails on every attempt fails the job, so deterministic breakage is
 * never masked.
 *
 * Usage: `node scripts/run-integration.mjs [extra vitest args...]`
 *        `INTEGRATION_ATTEMPTS=1` disables reruns (a single pass).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const TEST_ROOT = join(ROOT, "test", "integration");
const MAX_ATTEMPTS = Number(process.env.INTEGRATION_ATTEMPTS ?? 3);
const passthrough = process.argv.slice(2);

// Flags are forwarded to every attempt; bare positional args are vitest name
// filters (`npm run test:integration -- ens_claim`) and must be dropped on
// reruns, where we name the failed files explicitly — vitest ORs its
// positional filters, so keeping both would drag passing files back in.
const passthroughFlags = passthrough.filter((a) => a.startsWith("-"));

const scratch = mkdtempSync(join(tmpdir(), "voice-integration-"));
const isCI = Boolean(process.env.GITHUB_ACTIONS);

/** Emit a warning that survives to the GitHub job summary as an annotation. */
function warn(message) {
  console.log(isCI ? `::warning::${message}` : `WARNING: ${message}`);
}

/**
 * One vitest pass. `files` empty ⇒ the whole suite; otherwise only those files.
 * Returns the set of test files vitest reported as failed, plus whether the run
 * succeeded overall — the two are tracked separately because a run can fail
 * without attributing the failure to any file (a config error, a crashed
 * worker), and that must never be mistaken for "nothing to retry".
 */
function runVitest(files, attempt) {
  const outputFile = join(scratch, `attempt-${attempt}.json`);
  const args = [
    "vitest",
    "run",
    "--root",
    TEST_ROOT,
    // `default` keeps the human-readable stream in the log; `json` is what we
    // parse. Passing both means the rerun logic costs no observability.
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${outputFile}`,
    ...(files.length === 0 ? passthrough : passthroughFlags),
    ...files,
  ];

  return new Promise((resolve) => {
    const child = spawn("npx", args, { cwd: ROOT, stdio: "inherit" });
    child.on("exit", (code) => {
      let failed = [];
      let parsed = false;
      try {
        const report = JSON.parse(readFileSync(outputFile, "utf8"));
        failed = (report.testResults ?? [])
          .filter((t) => t.status === "failed")
          .map((t) => t.name);
        parsed = true;
      } catch {
        // Leave `parsed` false — the caller treats an unparseable report as
        // "cannot attribute the failure", which is a hard stop, not a retry.
      }
      resolve({ ok: code === 0, failed, parsed });
    });
  });
}

const rel = (f) => relative(TEST_ROOT, f);

// Cleanup runs on the way out rather than in a `finally`, because every exit
// below is a `process.exit` and that skips `finally` blocks.
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

let files = [];
for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
  if (attempt > 1) {
    warn(
      `Integration attempt ${attempt}/${MAX_ATTEMPTS}: rerunning ${files.length} ` +
        `file(s) that failed the previous attempt — ${files.map(rel).join(", ")}`,
    );
  }

  const { ok, failed, parsed } = await runVitest(files, attempt);
  if (ok) {
    if (attempt > 1) {
      warn(
        `Integration suite passed on attempt ${attempt} after rerunning ` +
          `${files.map(rel).join(", ")}. These files are FLAKY — treat this as a bug, ` +
          `not a pass.`,
      );
    }
    process.exit(0);
  }

  if (!parsed || failed.length === 0) {
    console.error(
      "Integration run failed without attributing the failure to a test file " +
        "(unparseable report, config error, or crashed worker). Not retrying.",
    );
    process.exit(1);
  }

  files = failed;
}

console.error(
  `Integration suite still failing after ${MAX_ATTEMPTS} attempts: ` +
    `${files.map(rel).join(", ")}`,
);
process.exit(1);
