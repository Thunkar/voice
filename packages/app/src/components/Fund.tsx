import { useState } from "react";

import type { ClaimStatus, VerifyPhase } from "../aztec/voice_client.ts";
import type { Eip1193Provider } from "../aztec/eth_claim.ts";
import { Claims, unclaimedClaims, type ClaimActions } from "./Claims.tsx";
import { TopUp } from "./TopUp.tsx";
import * as css from "./Fund.css.ts";

type Lane = "earn" | "buy";

/**
 * The dB funding switch — Voice's central proposition, made legible.
 *
 * dB has exactly two sources: prove something about yourself (a claim mints its
 * reward) or pay the fee reserve (bridged Fee Juice mints dB). Those are peers,
 * so they're presented as peers: two lanes behind one header, either one a click
 * away. Previously the paying lane was a dashed one-liner *below* a dozen claim
 * rows, which read as a footnote to the data path rather than the alternative to
 * it — you had to scroll past every disclosure on offer to find the option that
 * discloses nothing.
 *
 * The default lane is "earn" — it's the cheaper option for the user and the
 * interesting one — except when there's nothing left to prove, where "earn"
 * would be an empty tab.
 */
export function Fund({
  claims,
  network,
  weiPerDb,
  postPrice,
  broke,
  verifyPhase,
  verifyType,
  verifyError,
  address,
  actions,
  topupPhase,
  topupError,
  onTopup,
}: {
  claims: ClaimStatus[];
  network: string;
  weiPerDb: bigint;
  postPrice: bigint;
  /** Balance can't cover a post — surfaced in both lanes. */
  broke: boolean;
  verifyPhase: VerifyPhase | null;
  verifyType: string | null;
  verifyError: string | null;
  address: string;
  actions: ClaimActions;
  topupPhase: VerifyPhase | null;
  topupError: string | null;
  onTopup: (amountWei: bigint, provider?: Eip1193Provider) => void;
}) {
  const earnable = unclaimedClaims(claims).length;
  const [lane, setLane] = useState<Lane | null>(null);
  // Unset until the user picks, so the default keeps tracking `earnable` as
  // claims are earned (a sticky initial value would strand them on an empty tab).
  const active: Lane = lane ?? (earnable === 0 ? "buy" : "earn");
  // A flow in flight pins its own lane open — switching tabs mid-ceremony would
  // hide the status line the user is watching.
  const busyLane: Lane | null =
    verifyPhase !== null ? "earn" : topupPhase !== null ? "buy" : null;
  const shown = busyLane ?? active;

  return (
    <section className={css.card} aria-label="Fund your voice">
      <div className={css.header}>
        <span className={css.title}>Get dB</span>
        <span className={css.subtitle}>
          {broke
            ? "you're out — earn some by proving something, or buy some"
            : "earn it by proving something, or buy it with Fee Juice"}
        </span>
      </div>

      <div className={css.tabs} role="tablist" aria-label="How to get dB">
        <button
          role="tab"
          aria-selected={shown === "earn"}
          className={shown === "earn" ? css.tabActive : css.tab}
          onClick={() => setLane("earn")}
          data-testid="fund-earn"
        >
          <span className={css.tabName}>Prove it</span>
          <span className={css.tabHint}>
            {earnable === 0
              ? "nothing left to prove"
              : `${earnable} claim${earnable > 1 ? "s" : ""} · free`}
          </span>
        </button>
        <button
          role="tab"
          aria-selected={shown === "buy"}
          className={shown === "buy" ? css.tabActive : css.tab}
          onClick={() => setLane("buy")}
          data-testid="topup-open"
        >
          <span className={css.tabName}>Pay for it</span>
          <span className={css.tabHint}>bridged Fee Juice · no disclosure</span>
        </button>
      </div>

      <div className={css.lane} role="tabpanel">
        {shown === "earn" ? (
          earnable === 0 ? (
            <span className={css.empty}>
              Every claim this network offers is already on your badge. Pay for
              more dB, or keep earning from upvotes on your posts.
            </span>
          ) : (
            <Claims
              claims={claims}
              phase={verifyPhase}
              activeType={verifyType}
              error={verifyError}
              address={address}
              actions={actions}
              chrome={false}
            />
          )
        ) : (
          <TopUp
            network={network}
            weiPerDb={weiPerDb}
            postPrice={postPrice}
            broke={broke}
            phase={topupPhase}
            error={topupError}
            onTopup={onTopup}
          />
        )}
      </div>
    </section>
  );
}
