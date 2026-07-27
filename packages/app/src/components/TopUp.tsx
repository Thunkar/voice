import { useState } from "react";

import type { VerifyPhase } from "../aztec/voice_client.ts";
import { discoverEthWallets, type Eip1193Provider } from "../aztec/eth_claim.ts";
import { fixedTopup, TOPUP_POSTS } from "../aztec/topup.ts";
import * as css from "./TopUp.css.ts";

const PHASE_LABEL: Partial<Record<VerifyPhase, string>> = {
  bridge: "bridging on L1…",
  wait: "waiting for the L1→L2 message (can take a bit)…",
  mint: "minting your dB…",
};

/**
 * "Pay with currency": bridge Fee Juice from L1 into Voice's reserve and mint
 * dB. Needs no claim, and the tx pays for itself — so it works when both you and
 * the reserve are broke.
 *
 * Real networks top up a fixed size (`fixedTopup`, see there for why an amount
 * box is a footgun against an indivisible L1 faucet); local keeps the free-form
 * box for the dev loop.
 */
export function TopUp({
  network,
  weiPerDb,
  postPrice,
  broke,
  phase,
  error,
  onTopup,
}: {
  network: string;
  weiPerDb: bigint;
  /** Config `post_price` — the fixed top-up is priced in posts. */
  postPrice: bigint;
  /** Balance can't cover a post — say so, since this is the no-proof way out. */
  broke: boolean;
  phase: VerifyPhase | null;
  error: string | null;
  onTopup: (amountWei: bigint, provider?: Eip1193Provider) => void;
}) {
  const chooseAmount = network === "local";
  const [amount, setAmount] = useState("100");
  const typedDb = BigInt(amount || "0");
  const fixed = fixedTopup(postPrice, weiPerDb);
  const db = chooseAmount ? typedDb : fixed.db;
  const wei = chooseAmount ? typedDb * weiPerDb : fixed.wei;
  const busy = phase !== null && PHASE_LABEL[phase] !== undefined;

  const start = async () => {
    if (network === "local") {
      onTopup(wei);
      return;
    }
    const wallets = await discoverEthWallets();
    if (wallets.length === 0) {
      throw new Error("No Ethereum wallet found — install one and reload");
    }
    onTopup(wei, wallets[0].provider);
  };

  return (
    <section className={css.card} aria-label="Top up your balance">
      <span className={css.blurb}>
        {broke ? (
          <>
            <strong>You're out of dB.</strong> Nothing left to prove? Fund the
            fee reserve directly — bridged Fee Juice mints your dB.
          </>
        ) : (
          <>
            Nothing to prove, or nothing you want to disclose? Fund the fee
            reserve with bridged Fee Juice and it mints dB for you.
          </>
        )}
      </span>
      <span className={css.inlineRow}>
        {chooseAmount ? (
          <>
            <input
              className={css.input}
              aria-label="dB amount to mint"
              value={amount}
              inputMode="numeric"
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))}
              data-testid="topup-amount"
            />
            <span className={css.unit}>dB</span>
          </>
        ) : (
          <span className={css.fixedAmount} data-testid="topup-amount-fixed">
            +{db.toLocaleString("en-US")} dB
            <span className={css.unit}> · ~{TOPUP_POSTS.toString()} posts</span>
          </span>
        )}
        {busy && phase ? (
          <span className={css.status} data-testid="topup-status">
            {PHASE_LABEL[phase]}
          </span>
        ) : (
          <button
            className={css.button}
            disabled={db === 0n}
            onClick={() => void start()}
            data-testid="topup-button"
          >
            {network === "local" ? "Top up (dev bridge)" : "Top up"}
          </button>
        )}
      </span>
      {!chooseAmount && (
        <span className={css.note}>
          Signed with your Ethereum wallet on L1. The first top-up mints test Fee
          Juice from the faucet; later ones spend what that left over.
        </span>
      )}
      {error && (
        <span className={css.error} role="alert" data-testid="topup-error">
          {error}
        </span>
      )}
    </section>
  );
}
