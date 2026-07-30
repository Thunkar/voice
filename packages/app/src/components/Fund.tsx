import { useEffect, useRef, useState } from "react";

import type { ClaimStatus, VerifyPhase } from "../aztec/voice_client.ts";
import type { Eip1193Provider } from "../aztec/eth_claim.ts";
import { Claims, unclaimedClaims, type ClaimActions } from "./Claims.tsx";
import { Proven, provenClaims } from "./Proven.tsx";
import { TopUp } from "./TopUp.tsx";
import * as css from "./Fund.css.ts";

type Lane = "earn" | "buy" | "proven";

/** What each lane is for, in one line, in the same place on every lane. */
const LANE_BLURB: Record<Lane, string> = {
  earn: "Privately prove facts about yourself to get dB that you can use for posts and replies.",
  buy: "Nothing you can prove about yourself? You can still participate by funding the fee reserve to mint dB.",
  proven: "Facts you have already proven. Each one paid its reward once and pins a badge to your pseudonym.",
};

/**
 * The dB funding switch, behind the header's "Get dB" button.
 *
 * dB has exactly two sources: prove something about yourself (a claim mints its
 * reward) or pay the fee reserve (bridged Fee Juice mints dB). Those are peers,
 * so they're presented as peers rather than one being a footnote to the other.
 * A third lane collects what you have already proven, so a claim landing has
 * somewhere visible to land.
 *
 * The default lane is "earn" — the cheaper option and the interesting one —
 * except when there's nothing left to prove, where it would be an empty tab.
 *
 * All three lanes stay mounted and hide via `hidden`. Unmounting the earn lane
 * would discard whatever the user had typed into a claim form, which the
 * auto-switch below would otherwise do to them without their asking.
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
  const proven = provenClaims(claims);
  const [lane, setLane] = useState<Lane | null>(null);
  const [justProven, setJustProven] = useState<string | null>(null);
  // Unset until the user picks, so the default keeps tracking `earnable` as
  // claims are earned (a sticky initial value would strand them on an empty tab).
  const active: Lane = lane ?? (earnable === 0 ? "buy" : "earn");

  // A claim landing is the confirmation: the offer row vanishes from "Prove it",
  // so surface where it went instead of leaving the user wondering.
  const provenKey = proven.map((c) => c.info.type).join(",");
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    const current = new Set(provenKey === "" ? [] : provenKey.split(","));
    const first = known.current === null;
    const fresh = first ? undefined : [...current].find((t) => !known.current!.has(t));
    known.current = current;
    if (fresh !== undefined) {
      setJustProven(fresh);
      setLane("proven");
    }
  }, [provenKey]);
  // A flow in flight pins its own lane open — switching tabs mid-ceremony would
  // hide the status line the user is watching.
  const busyLane: Lane | null =
    verifyPhase !== null ? "earn" : topupPhase !== null ? "buy" : null;
  const shown = busyLane ?? active;

  const pickLane = (l: Lane) => {
    setLane(l);
    setJustProven(null);
  };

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
          onClick={() => pickLane("earn")}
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
          onClick={() => pickLane("buy")}
          data-testid="topup-open"
        >
          <span className={css.tabName}>Pay for it</span>
          <span className={css.tabHint}>bridged Fee Juice · no disclosure</span>
        </button>
        <button
          role="tab"
          aria-selected={shown === "proven"}
          className={shown === "proven" ? css.tabActive : css.tab}
          onClick={() => pickLane("proven")}
          data-testid="fund-proven"
        >
          <span className={css.tabName}>Already proven</span>
          <span className={css.tabHint}>
            {proven.length === 0
              ? "nothing yet"
              : `${proven.length} badge${proven.length > 1 ? "s" : ""} earned`}
          </span>
        </button>
      </div>

      <div className={css.lane} role="tabpanel">
        <p className={css.callout}>{LANE_BLURB[shown]}</p>
        <div hidden={shown !== "earn"}>
          {earnable === 0 ? (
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
          )}
        </div>
        <div hidden={shown !== "proven"}>
          <Proven claims={claims} justProven={justProven} />
        </div>
        <div hidden={shown !== "buy"}>
          <TopUp
            network={network}
            weiPerDb={weiPerDb}
            postPrice={postPrice}
            phase={topupPhase}
            error={topupError}
            onTopup={onTopup}
          />
        </div>
      </div>
    </section>
  );
}
