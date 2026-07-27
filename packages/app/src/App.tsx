import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Fr } from "@aztec/aztec.js/fields";

import { loadDeployments } from "./aztec/deployment.ts";
import type { OidcProviderName } from "./aztec/deployment.ts";
import { VoiceClient } from "./aztec/voice_client.ts";
import type { FeedPost, Profile, VerifyPhase } from "./aztec/voice_client.ts";
import { humanizeError } from "./aztec/errors.ts";
import type { Eip1193Provider } from "./aztec/eth_claim.ts";
import { jobQueue, type Job } from "./aztec/job_queue.ts";
import { txProgress } from "./aztec/tx_progress.ts";
import { useConnections } from "./connection.ts";
import { Header } from "./components/Header.tsx";
import { Onboarding } from "./components/Onboarding.tsx";
import { Composer } from "./components/Composer.tsx";
import { Feed } from "./components/Feed.tsx";
import type { ClaimActions } from "./components/Claims.tsx";
import { Fund } from "./components/Fund.tsx";
import { Admin } from "./components/Admin.tsx";
import { JobTray } from "./components/JobTray.tsx";
import * as css from "./App.css.ts";

const POLL_MS = 5000;
/** How long to keep a just-sent post on screen while waiting for its confirmed
 * event to be indexed, before giving up if it never appears. */
const GHOST_TTL_MS = 60_000;

const PHASE_LABEL: Record<string, string> = {
  connect: "connecting to the node…",
  account: "opening your local account…",
  register: "registering contracts…",
};

/** Human labels for the claim/verify phases surfaced in the job tray. */
const CLAIM_PHASE_LABEL: Record<string, string> = {
  signin: "sign-in",
  wallet: "wallet",
  sign: "signing",
  keys: "fetch keys",
  witness: "witness",
  prove: "proving",
  proof: "proof",
  send: "submitting",
  // Top-up ceremony (the only flow emitting these): L1 bridge → L1→L2 message
  // → the sponsored mint tx, whose real tx phases then take over.
  bridge: "bridging on L1",
  wait: "awaiting L1→L2",
  mint: "minting",
};

/** Approximate stepper position (into JobTray's STEPS) for each pre-tx claim
 * ceremony phase, so the tray's bars advance during OAuth/signing/browser
 * proving. Once the claim's own tx starts, its real tx phases take over. */
const CLAIM_PHASE_STEP: Record<string, number> = {
  wallet: 1,
  signin: 1,
  sign: 1,
  keys: 2,
  proof: 2,
  witness: 2,
  prove: 3,
  send: 4,
  // Top-up's pre-tx steps, kept ascending through the ceremony.
  bridge: 1,
  wait: 2,
  mint: 3,
};

/**
 * Merge the confirmed feed with in-flight queue jobs, so a post/upvote shows
 * instantly instead of waiting ~30s for inclusion:
 *   - a pending post whose message_id isn't yet in the confirmed feed is shown
 *     as a `pending` entry (deduped by message_id once it lands);
 *   - a post being upvoted is marked `upvotedByMe` (immediate button feedback;
 *     the count catches up on the next poll — no optimistic count flicker).
 */
/** An optimistic feed entry built from a post job. `pending` drives the
 * "sending…" affordance: true while the tx is in flight, false for a "ghost"
 * (already sent, just waiting for the confirmed event to be indexed). */
function optimisticPost(job: Job, profile: Profile | null, pending: boolean): FeedPost {
  return {
    // The message_id is computed lazily by the queue, so it may not be set yet —
    // key those by a synthetic id (derived from the job id) so they still render.
    messageId: job.intent.messageId
      ? BigInt(job.intent.messageId)
      : -BigInt("0x" + job.id.replace(/-/g, "").slice(0, 12)),
    pseudonymId: profile?.pseudonymId ?? 0n,
    author: profile?.name ?? "you",
    authorBadges: [],
    content: job.intent.content ?? "",
    parentId: BigInt(job.intent.parentId ?? "0"),
    nonce: 0n,
    upvotes: 0,
    attributions: [],
    earnings: 0n,
    blockNumber: Number.MAX_SAFE_INTEGER, // sorts to the top
    timestamp: job.createdAt,
    txHash: job.txHash ?? "",
    mine: true,
    upvotedByMe: false,
    pending,
  };
}

function withOptimistic(feed: FeedPost[], pending: Job[], profile: Profile | null): FeedPost[] {
  const confirmed = new Set(feed.map((p) => p.messageId.toString()));
  const beingUpvoted = new Set(
    pending.filter((j) => j.kind === "upvote").map((j) => j.intent.messageId),
  );
  const marked = feed.map((p) =>
    beingUpvoted.has(p.messageId.toString()) ? { ...p, upvotedByMe: true } : p,
  );
  const optimisticPosts: FeedPost[] = pending
    // Show a pending post until its confirmed entry appears.
    .filter((j) => j.kind === "post" && !(j.intent.messageId && confirmed.has(j.intent.messageId)))
    .map((j) => optimisticPost(j, profile, true));
  return [...optimisticPosts, ...marked];
}

export default function App() {
  // All current deployments, plus the one the user last selected. Switching
  // network rebinds the client, queue, and account, so it reloads the page.
  const deployments = useMemo(() => loadDeployments(), []);
  const deployment = useMemo(() => {
    const preferred = localStorage.getItem("voice:network");
    return deployments.find((d) => d.network === preferred) ?? deployments[0] ?? null;
  }, [deployments]);
  const switchNetwork = useCallback((n: string) => {
    localStorage.setItem("voice:network", n);
    window.location.reload();
  }, []);
  const { conns, reset } = useConnections(deployment);
  const conn = deployment ? conns[deployment.network] : undefined;
  const client = conn?.phase === "done" ? conn.client : null;

  const [synced, setSynced] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [feed, setFeed] = useState<FeedPost[]>([]);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [verifyPhase, setVerifyPhase] = useState<VerifyPhase | null>(null);
  const [verifyType, setVerifyType] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [topupPhase, setTopupPhase] = useState<VerifyPhase | null>(null);
  const [topupError, setTopupError] = useState<string | null>(null);
  // The ZKPassport request link — shown as a QR to scan with the phone app.
  const [zkpUrl, setZkpUrl] = useState<string | null>(null);
  const [authorFilter, setAuthorFilter] = useState<bigint | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Operator dashboard, reachable at #admin.
  const [showAdmin, setShowAdmin] = useState(window.location.hash === "#admin");
  useEffect(() => {
    const onHash = () => setShowAdmin(window.location.hash === "#admin");
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // The persistent action queue — jobs drive every write, survive refresh, and
  // resume automatically. Subscribe so the feed can render optimistically.
  const jobs = useSyncExternalStore(jobQueue.subscribe, jobQueue.getSnapshot);

  const refreshing = useRef(false);
  // Just-sent posts kept on screen until the confirmed feed catches up (see the
  // ghost-post retention in the render body). message_id → { post, captured-at }.
  const ghosts = useRef<Map<string, { post: FeedPost; at: number }>>(new Map());
  // Nonces of your own posts that currently hold an uncollected pot — folded
  // into the next post/upvote and collected by the "collect all" button.
  // Assigned in the render body; read at action time so it's always current.
  const collectNonces = useRef<string[]>([]);
  const refresh = useCallback(async () => {
    if (!client || refreshing.current) return;
    refreshing.current = true;
    try {
      const p = await client.getProfile();
      const f = await client.getFeed(p);
      setProfile(p);
      setFeed(f);
      setBalance(p ? await client.getBalance() : null);
      setSynced(true);
    } catch (err) {
      console.warn("refresh failed", err);
    } finally {
      refreshing.current = false;
    }
  }, [client]);

  // Bind the queue to this account and resume any persisted jobs.
  useEffect(() => {
    if (client) jobQueue.attach(client, client.address.toString());
  }, [client]);

  useEffect(() => {
    if (!client) return;
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [client, refresh]);

  // Refresh promptly whenever a job completes (a new post/upvote landed).
  const doneCount = jobs.filter((j) => j.status === "done").length;
  useEffect(() => {
    if (doneCount > 0) void refresh();
  }, [doneCount, refresh]);

  // ── Actions: enqueue and return immediately (never block the UI) ──────
  const doRegister = useCallback((name: string) => {
    // Debounce: ignore repeat clicks while a register job is already in flight.
    if (
      jobQueue
        .getSnapshot()
        .some(
          (j) =>
            j.kind === "register" &&
            (j.status === "queued" || j.status === "working" || j.status === "mining"),
        )
    )
      return;
    jobQueue.enqueue("register", { name }, "Register", `@${name}`);
  }, []);

  const doPost = useCallback((content: string) => {
    // Enqueue synchronously — persistence must never wait on an async call
    // (a PXE simulate can stall, which would drop the job). The message_id
    // (for idempotency + the optimistic feed) is derived lazily by the queue.
    const nonce = Fr.random();
    jobQueue.enqueue(
      "post",
      { content, parentId: "0", nonce: nonce.toString(), sweepNonces: collectNonces.current },
      "Post",
      content.slice(0, 48),
    );
  }, []);

  // The viewer's claims that can be flashed on an upvote (value != 0 = attached).
  const attributableClaims = useMemo(
    () =>
      (profile?.claims ?? [])
        .filter((c) => c.value !== 0n)
        .map((c) => ({ type: BigInt(c.info.type), value: c.value, label: c.label ?? "" })),
    [profile],
  );

  const doUpvote = useCallback(
    (messageId: bigint, attributions: { type: bigint; value: bigint }[]) => {
      if (attributions.length === 0) return; // attribution is mandatory
      jobQueue.enqueue(
        "upvote",
        {
          messageId: messageId.toString(),
          attributions: attributions.map((a) => ({
            type: a.type.toString(),
            value: a.value.toString(),
          })),
          sweepNonces: collectNonces.current,
        },
        attributions.length > 1 ? `Upvote ×${attributions.length}` : "Upvote",
        `post ${messageId.toString().slice(0, 8)}…`,
      );
    },
    [],
  );

  // Collect all your uncollected pots in one sponsored tx (the header button).
  // For when you're at 0 balance and can't take an action to fold the collect in.
  const doCollectAll = useCallback(() => {
    const nonces = collectNonces.current;
    if (nonces.length === 0) return;
    jobQueue.enqueue(
      "sweep",
      { sweepNonces: nonces },
      "Collect",
      `${nonces.length} post${nonces.length > 1 ? "s" : ""}`,
    );
  }, []);

  /** Shared wrapper for the claim flows (multi-step, kept inline — the OAuth /
   * signing / proving steps can't be auto-resumed like a plain tx). */
  const runClaim = useCallback(
    async (
      type: string | null,
      label: string,
      summary: string,
      fn: (onPhase: (p: VerifyPhase) => void) => Promise<unknown>,
    ) => {
      if (!client) return;
      setVerifyError(null);
      setVerifyType(type);
      // A tray entry for the inline flow (claims/claim-gated registration can't
      // be auto-resumed like a plain tx, so they run here, not in the queue).
      const job = jobQueue.track("claim", label, summary);
      const onPhase = (p: VerifyPhase) => {
        setVerifyPhase(p);
        job.setPhase(CLAIM_PHASE_LABEL[p] ?? p, CLAIM_PHASE_STEP[p]);
        // zkPassport: "send" is the SDK's last phase — the phone has returned the
        // proof, so its job is done. Dismiss the QR/spinner modal now and let the
        // claim tx finish in the job tray + toast, exactly like every other claim.
        // (No-op for non-zkPassport flows, where zkpUrl is already null.)
        if (p === "send") setZkpUrl(null);
      };
      try {
        // Tag the claim's own tx with the job id so the wallet's real tx-phase
        // events flow to this tray entry (via the queue's txProgress
        // subscription) — otherwise the bars/label freeze on the last ceremony
        // phase through the long proving/mining tail.
        await txProgress.runWithTxId(job.id, () => fn(onPhase));
        job.done();
        await refresh();
      } catch (err) {
        const msg = humanizeError(err);
        job.fail(msg);
        setVerifyError(msg);
      } finally {
        setVerifyPhase(null);
        setVerifyType(null);
        setZkpUrl(null); // dismiss the ZKPassport QR when the flow ends
      }
    },
    [client, refresh],
  );

  const claimTypeOf = useCallback(
    (kind: string, provider?: OidcProviderName, query?: string) =>
      deployment?.claims.find(
        (c) =>
          c.kind === kind &&
          (provider === undefined || c.provider === provider) &&
          (query === undefined || c.query === query),
      )?.type ?? null,
    [deployment],
  );

  // Registration-mode claim actions: the same claim flows as the Verify panel,
  // but each registers the pseudonym in one atomic `register_with_claim` tx
  // (passing the chosen handle). Lets any claim — not just Google/Ethereum — be
  // the signup, its reward funding the first posts.
  const registerActions = useCallback(
    (name: string): ClaimActions => ({
      onOidc: (provider) =>
        void runClaim(claimTypeOf("oidc", provider), "Register", `@${name}`, (onPhase) =>
          client!.registerWithOidc(name, provider, onPhase),
        ),
      onEthBalance: (provider, threshold) =>
        void runClaim(claimTypeOf("eth-balance"), "Register", `@${name}`, (onPhase) =>
          client!.claimEthBalance(provider, threshold, onPhase, name),
        ),
      onEns: (provider, label) =>
        void runClaim(claimTypeOf("ens"), "Register", `@${name}`, (onPhase) =>
          client!.claimEns(provider, label, onPhase, name),
        ),
      onToken: (provider, token, slot, threshold, kind) =>
        void runClaim(claimTypeOf(kind), "Register", `@${name}`, (onPhase) =>
          client!.claimToken(provider, token, slot, threshold, kind, onPhase, name),
        ),
      onSsh: (armoredSig, username) =>
        void runClaim(claimTypeOf("ssh"), "Register 🔑", `@${name}`, (onPhase) =>
          client!.claimSsh(armoredSig, username, onPhase, name),
        ),
      onSale: (provider) =>
        void runClaim(claimTypeOf("sale"), "Register 🎟", `@${name}`, (onPhase) =>
          client!.claimSaleParticipant(provider, onPhase, name),
        ),
      onZkPassport: (query) =>
        void runClaim(claimTypeOf("zkpassport", undefined, query), "Register", `@${name}`, (onPhase) =>
          client!.registerWithZkPassport(name, query, setZkpUrl, onPhase),
        ),
    }),
    [client, runClaim, claimTypeOf],
  );

  /**
   * "Pay with currency" gets the same tray entry and phase stepper as every other
   * write. Tracked inline rather than enqueued for the same reason claims are: the
   * L1 wallet signatures can't be replayed by the processor after a reload (see
   * `jobQueue.track`).
   */
  const topup = useCallback(
    async (amountWei: bigint, provider?: Eip1193Provider) => {
      if (!client || !deployment) return;
      setTopupError(null);
      const db = amountWei / BigInt(deployment.config.wei_per_db);
      const job = jobQueue.track("topup", "Top up", `+${db} dB`);
      try {
        // Tag the mint tx with the job id so its real tx phases land on this
        // tray entry instead of freezing on the last ceremony label.
        await txProgress.runWithTxId(job.id, () =>
          client.topup(
            amountWei,
            (p) => {
              setTopupPhase(p);
              job.setPhase(CLAIM_PHASE_LABEL[p] ?? p, CLAIM_PHASE_STEP[p]);
            },
            provider,
          ),
        );
        job.done();
        await refresh();
      } catch (err) {
        const msg = humanizeError(err);
        job.fail(msg);
        setTopupError(msg);
      } finally {
        setTopupPhase(null);
      }
    },
    [client, deployment, refresh],
  );

  const importAccount = useCallback((json: string) => {
    try {
      VoiceClient.importAccount(json);
      window.location.reload();
    } catch {
      setComposerError("That doesn't look like an exported Voice account.");
    }
  }, []);

  if (!deployment) {
    return (
      <div className={css.shell}>
        <Header network="—" handle={null} badges={[]} balance={null} />
        <div className={css.hint}>
          No deployment found.
          <br />
          Start a network (`aztec start --local-network`), then `npm run deploy`.
        </div>
      </div>
    );
  }

  const badges = profile?.claims.filter((c) => c.label !== null) ?? [];
  const confirmedIds = new Set(feed.map((p) => p.messageId.toString()));
  const pendingActions = jobs.filter(
    (j) =>
      (j.kind === "post" || j.kind === "upvote") &&
      (j.status === "queued" || j.status === "working" || j.status === "mining") &&
      // Drop a post's optimistic entry the moment its confirmed version shows,
      // even while the job is still finishing — avoids a brief double render.
      !(j.kind === "post" && j.intent.messageId && confirmedIds.has(j.intent.messageId)),
  );
  const mergedFeed = withOptimistic(feed, pendingActions, profile);

  // Your uncollected pots (own confirmed posts with earnings). `collectNonces`
  // feeds the folded-in collect on your next post/upvote; `pendingEarnings`
  // drives the header "collect" button.
  const myPots = feed.filter((p) => p.mine && p.earnings > 0n);
  const pendingEarnings = myPots.reduce((sum, p) => sum + p.earnings, 0n);
  collectNonces.current = myPots.map((p) => p.nonce.toString());

  // Ghost posts: a just-sent post's optimistic entry is dropped the moment its
  // job leaves the in-flight states, but the confirmed event can take another
  // poll or two to be indexed — leaving a gap where the message vanishes. Keep a
  // "ghost" of any done-but-unconfirmed post on screen until the feed shows it,
  // discarding it only after GHOST_TTL_MS if it never appears. The store is a ref
  // (so a ghost outlives its auto-dismissed queue job) updated here in render (so
  // there's never a frame without the message). Removal is confirmation-driven.
  const ghostStore = ghosts.current;
  const nowMs = Date.now();
  for (const j of jobs) {
    if (
      j.kind === "post" &&
      j.status === "done" &&
      j.intent.messageId &&
      !confirmedIds.has(j.intent.messageId) &&
      !ghostStore.has(j.intent.messageId)
    ) {
      ghostStore.set(j.intent.messageId, { post: optimisticPost(j, profile, false), at: nowMs });
    }
  }
  for (const [messageId, ghost] of ghostStore) {
    if (confirmedIds.has(messageId) || nowMs - ghost.at > GHOST_TTL_MS) ghostStore.delete(messageId);
  }
  const shownIds = new Set(mergedFeed.map((p) => p.messageId.toString()));
  const ghostPosts = [...ghostStore.values()]
    .map((g) => g.post)
    .filter((p) => !shownIds.has(p.messageId.toString()));

  const fullFeed = [...ghostPosts, ...mergedFeed];
  const visibleFeed =
    authorFilter === null ? fullFeed : fullFeed.filter((p) => p.pseudonymId === authorFilter);
  // In-flight registration: the local faucet path (a `register` job) or a
  // claim-gated path (OIDC/ETH, which runs inline via verifyPhase while there's
  // still no profile). Either way we move the user off the form and onto the
  // read-only feed until the pseudonym lands.
  const registering =
    jobs.some(
      (j) =>
        j.kind === "register" &&
        (j.status === "queued" || j.status === "working" || j.status === "mining"),
    ) || (profile === null && verifyPhase !== null);

  if (showAdmin && client) {
    return (
      <div className={css.shell}>
        <Admin
          deployment={deployment}
          client={client}
          onClose={() => {
            window.location.hash = "";
            setShowAdmin(false);
          }}
        />
        <JobTray />
      </div>
    );
  }

  // While `zkpUrl` is up we're in a ZKPassport flow, so `verifyPhase` carries the
  // ZkPassportPhase: request (QR shown, waiting) → scan (phone opened the request)
  // → prove (phone generating the proof) → send (proof received, claim tx runs).
  const zkpWaiting = verifyPhase === null || verifyPhase === "request";
  const zkpModal =
    zkpUrl !== null ? (
      <div
        role="dialog"
        aria-modal="true"
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 1000,
          background: "rgba(0,0,0,0.65)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            background: "#fff",
            color: "#111",
            padding: 24,
            borderRadius: 12,
            maxWidth: 340,
            textAlign: "center",
          }}
        >
          {zkpWaiting ? (
            <>
              <h3 style={{ margin: "0 0 12px" }}>Scan with the ZKPassport app</h3>
              <div style={{ background: "#fff", padding: 8, display: "inline-block", borderRadius: 8 }}>
                <QRCodeSVG value={zkpUrl} size={232} />
              </div>
              <p style={{ fontSize: 13, opacity: 0.7, margin: "12px 0 0" }}>
                Open ZKPassport on your phone and scan this — or{" "}
                <a href={zkpUrl}>tap here</a> if this is that device.
              </p>
            </>
          ) : (
            <>
              <h3 style={{ margin: "0 0 4px" }}>Generating proof</h3>
              <div className={css.zkpSpinner} aria-hidden />
              <p style={{ fontSize: 13, opacity: 0.7, margin: "12px 0 0" }} role="status" aria-live="polite">
                Your passport proof is being generated on your phone. This can take
                up to a minute — keep the ZKPassport app open.
              </p>
            </>
          )}
          <button style={{ marginTop: 16 }} onClick={() => setZkpUrl(null)}>
            Cancel
          </button>
        </div>
      </div>
    ) : null;

  return (
    <div className={css.shell}>
      {zkpModal}
      <Header
        network={deployment.network}
        networks={deployments.map((d) => d.network)}
        onNetworkChange={switchNetwork}
        handle={profile?.name ?? null}
        badges={badges.map((c) => ({
          type: BigInt(c.info.type),
          kind: c.info.kind,
          label: c.label!,
        }))}
        balance={balance}
        address={client?.address.toString() ?? null}
        pendingEarnings={pendingEarnings}
        onCollect={doCollectAll}
        onExport={() => VoiceClient.exportAccount()}
      />

      {(!conn || conn.phase === "connect" || conn.phase === "account" || conn.phase === "register") && (
        <div className={css.connecting} data-testid="connecting">
          {PHASE_LABEL[conn?.phase ?? "connect"]}
        </div>
      )}

      {conn?.phase === "error" && (
        <>
          <div className={css.error}>{conn.message}</div>
          <button className={css.retry} onClick={() => reset(deployment.network)}>
            Retry
          </button>
        </>
      )}

      {client && !synced && <div className={css.connecting}>syncing…</div>}

      {client && synced && profile === null && (
        <div className={css.narrow}>
          {registering ? (
            // Registration is in flight — move the user to the (read-only) feed
            // immediately and block interaction until the pseudonym lands.
            // Progress shows in the activity tray; the full app renders the
            // moment the profile appears.
            <div className={css.settingUp} data-testid="setting-up">
              <span className={css.settingUpSpinner} aria-hidden />
              <div>
                <strong>Setting up your pseudonym…</strong>
                <p className={css.settingUpHint}>
                  This takes a few seconds — watch progress in the activity tray.
                  You'll drop into the feed automatically.
                </p>
              </div>
            </div>
          ) : (
            <Onboarding
              deployment={deployment}
              busy={registering}
              phase={verifyPhase}
              activeType={verifyType}
              error={composerError ?? verifyError}
              address={client.address.toString()}
              onRegister={doRegister}
              registerActions={registerActions}
              onImport={importAccount}
            />
          )}
          <Feed
            posts={visibleFeed}
            upvotePrice={deployment.config.upvote_price}
            busyId={null}
            onUpvote={() => {}}
            readOnly
          />
        </div>
      )}

      {client && profile !== null && (
        <div className={css.workspace}>
          <main className={css.main}>
            <Composer
              price={deployment.config.post_price}
              balance={balance ?? 0n}
              busy={false}
              error={composerError}
              onPost={(content) => void doPost(content)}
            />
            {authorFilter !== null && (
              <button
                className={css.filterBanner}
                onClick={() => setAuthorFilter(null)}
                data-testid="clear-filter"
              >
                showing one voice — tap to hear everyone again
              </button>
            )}
            <Feed
              posts={visibleFeed}
              upvotePrice={deployment.config.upvote_price}
              busyId={null}
              onUpvote={(id, attributions) => doUpvote(id, attributions)}
              onAuthorClick={(pid) => setAuthorFilter(authorFilter === pid ? null : pid)}
              myClaims={attributableClaims}
            />
          </main>

          {sidebarOpen ? (
            <aside className={css.sidebar}>
              <button
                className={css.sidebarToggle}
                onClick={() => setSidebarOpen(false)}
                data-testid="sidebar-hide"
              >
                hide ▸
              </button>
              <Fund
                claims={profile.claims}
                network={deployment.network}
                weiPerDb={BigInt(deployment.config.wei_per_db)}
                postPrice={BigInt(deployment.config.post_price)}
                broke={(balance ?? 0n) < BigInt(deployment.config.post_price)}
                verifyPhase={verifyPhase}
                verifyType={verifyType}
                verifyError={verifyError}
                address={client.address.toString()}
                topupPhase={topupPhase}
                topupError={topupError}
                onTopup={(amountWei, provider) => void topup(amountWei, provider)}
                actions={{
                  onOidc: (provider) =>
                    void runClaim(claimTypeOf("oidc", provider), "Verify 🏢", "workplace", (onPhase) =>
                      client.verifyOidc(provider, onPhase),
                    ),
                  onEthBalance: (provider, threshold) =>
                    void runClaim(claimTypeOf("eth-balance"), "Verify", "ETH balance", (onPhase) =>
                      client.claimEthBalance(provider, threshold, onPhase),
                    ),
                  onEns: (provider, label) =>
                    void runClaim(claimTypeOf("ens"), "Verify", `${label}.eth`, (onPhase) =>
                      client.claimEns(provider, label, onPhase),
                    ),
                  onToken: (provider, token, slot, threshold, kind) =>
                    void runClaim(
                      claimTypeOf(kind),
                      "Verify",
                      kind === "erc20" ? "ERC-20 balance" : "NFT holder",
                      (onPhase) => client.claimToken(provider, token, slot, threshold, kind, onPhase),
                    ),
                  onSsh: (armoredSig, username) =>
                    void runClaim(claimTypeOf("ssh"), "Verify 🔑", `github.com/${username}`, (onPhase) =>
                      client.claimSsh(armoredSig, username, onPhase),
                    ),
                  onSale: (provider) =>
                    void runClaim(claimTypeOf("sale"), "Verify 🎟", "token sale", (onPhase) =>
                      client.claimSaleParticipant(provider, onPhase),
                    ),
                  onZkPassport: (query) =>
                    void runClaim(
                      claimTypeOf("zkpassport", undefined, query),
                      query === "age" ? "Verify 🔞" : "Verify 📍",
                      query === "age" ? "18 or older" : "nationality",
                      (onPhase) => client.verifyZkPassport(query, setZkpUrl, onPhase),
                    ),
                }}
              />
            </aside>
          ) : (
            <button
              className={css.sidebarShow}
              onClick={() => setSidebarOpen(true)}
              data-testid="sidebar-show"
            >
              ◂ Verify &amp; earn
            </button>
          )}
        </div>
      )}

      <footer className={css.footer}>
        dB (“decibels”) are Voice's loudness budget: posting and upvoting burn
        them, upvotes route a share to the author, claims and top-ups mint them.
        Everything runs client-side against Aztec — there is no server.{" "}
        <a className={css.footerLink} href="#admin">
          operator dashboard
        </a>
      </footer>

      <JobTray />
    </div>
  );
}
