/**
 * Per-account serialization for L1 writes.
 *
 * The deploy runner fans same-account action callbacks out concurrently
 * (`Promise.all(batch.map(...call...))` in deploy/runner.ts), and several of
 * those callbacks send L1 txs from the SAME funder key (deployVoiceAnchor /
 * anchorBlock / deployMockRootRegistry / deployRegistryAnchor / anchorRoots /
 * bridgeFeeJuice). The viem client built by `createExtendedL1Client` has no
 * nonce manager, so each send reads the `pending` nonce at call time — two
 * concurrent sends grab the SAME nonce and the second is rejected with
 * "replacement transaction underpriced".
 *
 * Funnel every L1 write for a given account through this lock so its nonces stay
 * sequential. Writes from different accounts (different keys) still run in
 * parallel, and the non-L1 parts of each flow (waiting on the L1→L2 message)
 * overlap freely — only the on-chain submit is serialized.
 */

/** Per-key promise chain; the next waiter runs after the previous one settles. */
const tails = new Map<string, Promise<unknown>>();

/**
 * Run `fn` after every prior `withL1Lock(key, …)` for the same `key` has
 * settled. `key` should identify the sending account (its private key works):
 * same key ⇒ serialized, different keys ⇒ concurrent. A rejecting `fn` does not
 * stall the queue — the failure propagates only to that call's caller.
 */
export function withL1Lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  // `.then(fn, fn)` runs fn regardless of the previous flow's outcome.
  const run = prev.then(fn, fn);
  // The next waiter chains off a settled sentinel so one rejection can't block it.
  tails.set(
    key,
    run.then(
      () => {},
      () => {},
    ),
  );
  return run;
}
