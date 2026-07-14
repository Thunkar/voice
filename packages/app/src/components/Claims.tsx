import { useState } from "react";

import type { ClaimInfo, OidcProviderName } from "../aztec/deployment.ts";
import type { ClaimStatus, VerifyPhase } from "../aztec/voice_client.ts";
import { discoverEthWallets, type DiscoveredWallet, type Eip1193Provider } from "../aztec/eth_claim.ts";
import * as css from "./Claims.css.ts";

const PHASE_LABEL: Record<VerifyPhase, string> = {
  signin: "waiting for sign-in…",
  keys: "fetching provider keys…",
  witness: "reading your token in zero knowledge…",
  prove: "proving (this stays on your device)…",
  send: "sending the sponsored claim…",
  wallet: "waiting for your wallet…",
  sign: "sign the binding message in your wallet…",
  proof: "fetching the L1 proof…",
  bridge: "bridging on L1…",
  wait: "waiting for the L1→L2 message…",
  mint: "minting your dB…",
};

export interface ClaimActions {
  onOidc: (provider: OidcProviderName) => void;
  onEthAddress: (provider: Eip1193Provider) => void;
  onEthBalance: (provider: Eip1193Provider, thresholdEth: bigint) => void;
  onEns: (provider: Eip1193Provider, label: string) => void;
  onToken: (
    provider: Eip1193Provider,
    token: string,
    mappingSlot: bigint,
    threshold: bigint,
    kind: "erc20" | "erc721",
  ) => void;
}

/** One wallet-picking flow shared by every ETH-wallet row. `pick` runs `use`
 * with the sole wallet, or defers to a picker dialog that calls `choose`. */
function useEthWallet() {
  const [wallets, setWallets] = useState<DiscoveredWallet[] | null>(null);
  const [pending, setPending] = useState<{ use: (p: Eip1193Provider) => void } | null>(null);
  const pick = async (use: (provider: Eip1193Provider) => void) => {
    const found = await discoverEthWallets();
    if (found.length === 0) {
      throw new Error("No Ethereum wallet found — install one (e.g. MetaMask) and reload");
    }
    if (found.length === 1) use(found[0].provider);
    else {
      setPending({ use });
      setWallets(found);
    }
  };
  const choose = (provider: Eip1193Provider) => {
    pending?.use(provider);
    setPending(null);
    setWallets(null);
  };
  return { wallets, setWallets, pick, choose };
}


/**
 * "Pay with data": every claim the network offers, with its reward and state.
 * Proofs are generated on-device; only the claim value ever becomes public.
 */
export function Claims({
  claims,
  phase,
  activeType,
  error,
  actions,
}: {
  claims: ClaimStatus[];
  phase: VerifyPhase | null;
  /** Which claim type is mid-flight (matches `phase`). */
  activeType: string | null;
  error: string | null;
  actions: ClaimActions;
}) {
  const [threshold, setThreshold] = useState("1");
  const [ensLabel, setEnsLabel] = useState("");
  const [tokenAddr, setTokenAddr] = useState("");
  const [tokenSlot, setTokenSlot] = useState("0");
  const [localError, setLocalError] = useState<string | null>(null);
  const { wallets, setWallets, pick, choose } = useEthWallet();

  // "supporter" is a pseudoclaim earned by topping up, not something to verify
  // here — it shows as a badge once earned, never as a claimable row.
  const unclaimed = claims.filter((c) => c.value === 0n && c.info.kind !== "supporter");
  if (unclaimed.length === 0) return null;

  const busy = phase !== null;

  /** Discover a wallet, then run `use` with it — surfacing errors inline. */
  const withWallet = (use: (p: Eip1193Provider) => void) => {
    setLocalError(null);
    void pick(use).catch((err) =>
      setLocalError(err instanceof Error ? err.message : String(err)),
    );
  };

  const rowButton = (c: ClaimStatus) => {
    const disabled = busy;
    switch (c.info.kind) {
      case "oidc":
        return (
          <button
            className={css.button}
            disabled={disabled}
            onClick={() => actions.onOidc(c.info.provider!)}
            data-testid={c.info.provider === "google" ? "verify-work-button" : `verify-${c.info.provider}-button`}
          >
            Sign in
          </button>
        );
      case "mock":
        // Country / 18+ are zkpassport-style claims — the real in-browser
        // proving isn't wired yet (the dev MockVerifier "proves" nothing), so
        // they're surfaced as coming, not clickable.
        return (
          <span className={css.soon} title="zkpassport proofs land with the public deployment">
            soon
          </span>
        );
      case "eth-address":
        return (
          <button
            className={css.button}
            disabled={disabled}
            data-testid="claim-eth-button"
            onClick={() => withWallet(actions.onEthAddress)}
          >
            Connect wallet
          </button>
        );
      case "eth-balance":
        return (
          <span className={css.inlineRow}>
            <input
              className={css.smallInput}
              aria-label="ETH threshold to prove"
              value={threshold}
              inputMode="numeric"
              onChange={(e) => setThreshold(e.target.value.replace(/[^0-9]/g, ""))}
            />
            <span className={css.unit}>ETH</span>
            <button
              className={css.button}
              disabled={disabled || threshold === "" || threshold === "0"}
              onClick={() => withWallet((p) => actions.onEthBalance(p, BigInt(threshold)))}
            >
              Prove
            </button>
          </span>
        );
      case "ens":
        return (
          <span className={css.inlineRow}>
            <input
              className={css.smallInput}
              aria-label="ENS label (without .eth)"
              placeholder="voicetest"
              value={ensLabel}
              onChange={(e) => setEnsLabel(e.target.value.trim().replace(/\.eth$/, ""))}
            />
            <span className={css.unit}>.eth</span>
            <button
              className={css.button}
              disabled={disabled || ensLabel === ""}
              data-testid="claim-ens-button"
              onClick={() => withWallet((p) => actions.onEns(p, ensLabel))}
            >
              Prove
            </button>
          </span>
        );
      case "erc20":
      case "erc721":
        return (
          <span className={css.inlineRow}>
            <input
              className={css.smallInput}
              aria-label="Token contract address"
              placeholder="0x… token"
              value={tokenAddr}
              onChange={(e) => setTokenAddr(e.target.value.trim())}
            />
            <input
              className={css.smallInput}
              aria-label="balanceOf mapping slot"
              title="storage slot of the balanceOf mapping (0 for the test token)"
              value={tokenSlot}
              inputMode="numeric"
              onChange={(e) => setTokenSlot(e.target.value.replace(/[^0-9]/g, ""))}
            />
            <button
              className={css.button}
              disabled={disabled || !/^0x[0-9a-fA-F]{40}$/.test(tokenAddr) || tokenSlot === ""}
              data-testid={`claim-${c.info.kind}-button`}
              onClick={() =>
                withWallet((p) =>
                  actions.onToken(
                    p,
                    tokenAddr,
                    BigInt(tokenSlot),
                    c.info.kind === "erc20" ? BigInt(threshold || "1") : 1n,
                    c.info.kind as "erc20" | "erc721",
                  ),
                )
              }
            >
              Prove
            </button>
          </span>
        );
      case "ssh":
        return (
          <span
            className={css.soon}
            title="SSH-key proofs land with the public deployment"
          >
            soon
          </span>
        );
      case "supporter":
        return null; // earned by topping up, never listed here (filtered above)
    }
  };

  return (
    <section className={css.card} aria-label="Verify claims and earn dB">
      <div className={css.headerRow}>
        <span className={css.title}>Verify &amp; earn</span>
        <span className={css.subtitle}>
          prove things about yourself — on your device, in zero knowledge
        </span>
      </div>
      <ul className={css.list}>
        {unclaimed.map((c) => (
          <li className={css.row} key={c.info.type}>
            <div className={css.rowHead}>
              <span className={css.claimName}>{claimIcon(c.info)} {c.info.name}</span>
              <span className={css.reward}>+{c.info.reward} dB</span>
            </div>
            <div className={css.rowAction}>
              {activeType === c.info.type && phase ? (
                <span className={css.status} data-testid="verify-status">
                  {PHASE_LABEL[phase]}
                </span>
              ) : (
                rowButton(c)
              )}
            </div>
          </li>
        ))}
      </ul>
      {wallets && (
        <div className={css.walletPicker} role="dialog" aria-label="Choose a wallet">
          {wallets.map((w) => (
            <button
              key={w.rdns}
              className={css.walletOption}
              onClick={() => choose(w.provider)}
            >
              <img src={w.icon} alt="" width={18} height={18} /> {w.name}
            </button>
          ))}
          <button className={css.walletOption} onClick={() => setWallets(null)}>
            cancel
          </button>
        </div>
      )}
      {(error ?? localError) && (
        <span className={css.error} data-testid="verify-error" role="alert">
          {error ?? localError}
        </span>
      )}
    </section>
  );
}

function claimIcon(info: ClaimInfo): string {
  switch (info.kind) {
    case "oidc":
      return "🏢";
    case "eth-address":
    case "eth-balance":
    case "ens":
      return "⟠";
    case "erc20":
      return "◈";
    case "erc721":
      return "🖼";
    case "ssh":
      return "🔑";
    case "supporter":
      return "🎗";
    case "mock":
      return info.type === "2" ? "🔞" : "📍";
  }
}
