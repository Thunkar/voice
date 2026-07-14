import { useState } from "react";

import type { VerifyPhase } from "../aztec/voice_client.ts";
import { discoverEthWallets, type Eip1193Provider } from "../aztec/eth_claim.ts";
import * as css from "./TopUp.css.ts";

const PHASE_LABEL: Partial<Record<VerifyPhase, string>> = {
  bridge: "bridging on L1…",
  wait: "waiting for the L1→L2 message (can take a bit)…",
  mint: "minting your dB…",
};

/**
 * "Pay with currency": bridge Fee Juice from L1 into Voice's reserve and mint
 * dB. The only way out of an empty balance that needs no claim — and the tx
 * pays for itself, so it works when both you and the reserve are broke.
 */
export function TopUp({
  network,
  weiPerDb,
  broke,
  phase,
  error,
  onTopup,
}: {
  network: string;
  weiPerDb: bigint;
  /** Balance can't cover a post — keep the card open and prominent. */
  broke: boolean;
  phase: VerifyPhase | null;
  error: string | null;
  onTopup: (amountWei: bigint, provider?: Eip1193Provider) => void;
}) {
  const [amount, setAmount] = useState("100");
  const [opened, setOpened] = useState(false);
  const db = BigInt(amount || "0");
  const wei = db * weiPerDb;
  const busy = phase !== null && PHASE_LABEL[phase] !== undefined;

  if (!broke && !opened && !busy) {
    return (
      <button
        className={css.collapsed}
        onClick={() => setOpened(true)}
        data-testid="topup-open"
      >
        + add dB (top up with bridged Fee Juice)
      </button>
    );
  }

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
        Out of dB, or nothing to prove? <strong>Top up with currency</strong> —
        bridged Fee Juice funds the fee reserve and mints your dB.
      </span>
      <span className={css.inlineRow}>
        <input
          className={css.input}
          aria-label="dB amount to mint"
          value={amount}
          inputMode="numeric"
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))}
          data-testid="topup-amount"
        />
        <span className={css.unit}>dB</span>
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
      {error && (
        <span className={css.error} role="alert" data-testid="topup-error">
          {error}
        </span>
      )}
    </section>
  );
}
