import { useState } from "react";

import type { ClaimInfo, OidcProviderName, ZkPassportQuery } from "../aztec/deployment.ts";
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
  request: "connecting to ZKPassport…",
  scan: "scan the link/QR with the ZKPassport app…",
};

export interface ClaimActions {
  onOidc: (provider: OidcProviderName) => void;
  onEthBalance: (provider: Eip1193Provider, thresholdEth: bigint) => void;
  onEns: (provider: Eip1193Provider, label: string) => void;
  onToken: (
    provider: Eip1193Provider,
    token: string,
    mappingSlot: bigint,
    threshold: bigint,
    kind: "erc20" | "erc721",
  ) => void;
  onSsh: (armoredSig: string, username: string) => void;
  onSale: (provider: Eip1193Provider) => void;
  onZkPassport: (query: ZkPassportQuery) => void;
}

/**
 * The claims still worth offering — what this panel renders, and what callers
 * (the Fund switch) need to know before choosing a default tab.
 *
 * "supporter" is a pseudoclaim earned by topping up, not something to verify
 * here — it shows as a badge once earned, never as a claimable row.
 *
 * "GitHub SSH key" is one logical claim over three key types (ecdsa = 15,
 * ed25519 = 16, rsa = 18): keep a single row (the ecdsa entry) whose paste form
 * auto-detects the type, drop it once earned via ANY of them, and never render
 * the ed25519/rsa entries as rows of their own.
 */
export function unclaimedClaims(claims: ClaimStatus[]): ClaimStatus[] {
  const isGithub = (k: string) => k === "ssh" || k === "ssh-ed25519" || k === "ssh-rsa";
  const hasGithub = claims.some((c) => isGithub(c.info.kind) && c.value !== 0n);
  return claims.filter(
    (c) =>
      c.value === 0n &&
      c.info.kind !== "supporter" &&
      c.info.kind !== "ssh-ed25519" &&
      c.info.kind !== "ssh-rsa" &&
      !(c.info.kind === "ssh" && hasGithub),
  );
}

interface TokenInput {
  addr: string;
  slot: string;
}

const EMPTY_TOKEN_INPUT: TokenInput = { addr: "", slot: "0" };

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
  address,
  actions,
  disabled = false,
  heading = "Verify & earn",
  subheading = "prove things about yourself — on your device, in zero knowledge",
  chrome = true,
}: {
  claims: ClaimStatus[];
  phase: VerifyPhase | null;
  /** Which claim type is mid-flight (matches `phase`). */
  activeType: string | null;
  error: string | null;
  /** The connected account address — shown in the SSH signing command. */
  address: string;
  actions: ClaimActions;
  /** Force every action disabled (e.g. registration mode before a valid handle). */
  disabled?: boolean;
  /** Card header — overridable so the same panel reads right at registration. */
  heading?: string;
  subheading?: string;
  /** Draw the card frame + heading. False when nested (the Fund switch supplies
   * both), so the rows don't sit in a box inside a box. */
  chrome?: boolean;
}) {
  const [threshold, setThreshold] = useState("1");
  const [ensLabel, setEnsLabel] = useState("");
  const [tokenInputs, setTokenInputs] = useState<Record<string, TokenInput>>({});
  const [sshUser, setSshUser] = useState("");
  const [sshSig, setSshSig] = useState("");
  const [sshCopied, setSshCopied] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const { wallets, setWallets, pick, choose } = useEthWallet();

  const unclaimed = unclaimedClaims(claims);
  if (unclaimed.length === 0) return null;

  const busy = phase !== null;

  const tokenInput = (type: string) => tokenInputs[type] ?? EMPTY_TOKEN_INPUT;

  const patchTokenInput = (type: string, patch: Partial<TokenInput>) =>
    setTokenInputs((prev) => ({
      ...prev,
      [type]: { ...(prev[type] ?? EMPTY_TOKEN_INPUT), ...patch },
    }));

  /** Discover a wallet, then run `use` with it — surfacing errors inline. */
  const withWallet = (use: (p: Eip1193Provider) => void) => {
    setLocalError(null);
    void pick(use).catch((err) =>
      setLocalError(err instanceof Error ? err.message : String(err)),
    );
  };

  const rowButton = (c: ClaimStatus) => {
    const rowDisabled = busy || disabled;
    switch (c.info.kind) {
      case "oidc":
        return (
          <button
            className={css.button}
            disabled={rowDisabled}
            onClick={() => actions.onOidc(c.info.provider!)}
            data-testid={c.info.provider === "google" ? "verify-work-button" : `verify-${c.info.provider}-button`}
          >
            Sign in
          </button>
        );
      case "zkpassport":
        // Nationality / 18+ — proved on the phone via the ZKPassport app; the
        // SDK returns a link (opened for QR scanning) and Voice verifies the
        // resulting outer proof in-contract.
        return (
          <button
            className={css.button}
            disabled={rowDisabled}
            onClick={() => actions.onZkPassport(c.info.query!)}
            data-testid={`verify-zkpassport-${c.info.query}-button`}
          >
            Prove with passport
          </button>
        );
      case "eth-balance":
        return (
          <span className={css.inlineRow}>
            <input
              className={css.smallInput}
              aria-label="ETH threshold to prove (minimum 1)"
              value={threshold}
              inputMode="numeric"
              onChange={(e) => setThreshold(e.target.value.replace(/[^0-9]/g, ""))}
            />
            <span className={css.unit}>ETH</span>
            <button
              className={css.button}
              // The verifier floors the claim at 1 whole ETH (a ~0-balance
              // address is trivially created, so a sub-1-ETH badge is no sybil
              // signal), so anything below 1 can't be proven.
              disabled={rowDisabled || threshold === "" || BigInt(threshold || "0") < 1n}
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
              disabled={rowDisabled || ensLabel === ""}
              data-testid="claim-ens-button"
              onClick={() => withWallet((p) => actions.onEns(p, ensLabel))}
            >
              Prove
            </button>
          </span>
        );
      case "erc20":
      case "erc721": {
        const { addr, slot } = tokenInput(c.info.type);
        return (
          <span className={css.inlineRow}>
            <input
              className={css.smallInput}
              aria-label="Token contract address"
              placeholder="0x… token"
              value={addr}
              onChange={(e) => patchTokenInput(c.info.type, { addr: e.target.value.trim() })}
            />
            <input
              className={css.smallInput}
              aria-label="balanceOf mapping slot"
              title="storage slot of the balanceOf mapping (0 for the test token)"
              value={slot}
              inputMode="numeric"
              onChange={(e) =>
                patchTokenInput(c.info.type, { slot: e.target.value.replace(/[^0-9]/g, "") })
              }
            />
            <button
              className={css.button}
              disabled={rowDisabled || !/^0x[0-9a-fA-F]{40}$/.test(addr) || slot === ""}
              data-testid={`claim-${c.info.kind}-button`}
              onClick={() =>
                withWallet((p) =>
                  actions.onToken(
                    p,
                    addr,
                    BigInt(slot),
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
      }
      case "ssh-ed25519": // filtered out of `unclaimed`; here only for exhaustiveness
      case "ssh-rsa": // (same)
      case "ssh": {
        // Paste a real `ssh-keygen -Y sign -n voice` signature of the binding
        // message — no wallet, no browser proving; the badge is your username.
        // The form accepts either curve (ecdsa or ed25519); claimSsh auto-routes.
        const ready = sshUser.trim() !== "" && /BEGIN SSH SIGNATURE/.test(sshSig);
        // Signs the account binding with your GitHub SSH key. id_ed25519 is
        // GitHub's common key; swap `-f` for id_ecdsa (or your key) if needed.
        // `rm -f v v.sig` first: `ssh-keygen -Y sign` refuses to overwrite an
        // existing .sig and blocks on an "Overwrite (y/n)?" prompt, so re-running
        // (e.g. after switching -f to another key) otherwise looks like a hang.
        const sshCmd =
          `rm -f v v.sig && printf 'Voice binds ${address}' > v && \\\n` +
          `ssh-keygen -Y sign -n voice -f ~/.ssh/id_ed25519 v && cat v.sig`;
        const copyCmd = () => {
          void navigator.clipboard?.writeText(sshCmd).then(
            () => {
              setSshCopied(true);
              setTimeout(() => setSshCopied(false), 1500);
            },
            () => setLocalError("Couldn't access the clipboard — copy the command manually"),
          );
        };
        return (
          <span className={css.sshForm}>
            <div className={css.sshCmd}>
              <div className={css.sshCmdHead}>
                <span>1. sign the binding message with your GitHub key:</span>
                <button
                  className={css.copyButton}
                  type="button"
                  onClick={copyCmd}
                  data-testid="claim-ssh-copy"
                >
                  {sshCopied ? "copied ✓" : "copy"}
                </button>
              </div>
              <code className={css.sshCmdText}>{sshCmd}</code>
            </div>
            <input
              className={css.smallInput}
              aria-label="GitHub username"
              placeholder="github username"
              value={sshUser}
              onChange={(e) => setSshUser(e.target.value.trim())}
            />
            <textarea
              className={css.sshPaste}
              aria-label="ssh-keygen -Y sign signature"
              placeholder="2. paste the -----BEGIN SSH SIGNATURE----- block here"
              value={sshSig}
              onChange={(e) => setSshSig(e.target.value)}
            />
            <button
              className={css.button}
              disabled={rowDisabled || !ready}
              data-testid="claim-ssh-button"
              onClick={() => actions.onSsh(sshSig, sshUser)}
            >
              Prove
            </button>
          </span>
        );
      }
      case "sale":
        return (
          <button
            className={css.button}
            disabled={rowDisabled}
            data-testid="claim-sale-button"
            onClick={() => withWallet(actions.onSale)}
          >
            Connect wallet
          </button>
        );
      case "supporter":
        return null; // earned by topping up, never listed here (filtered above)
    }
  };

  return (
    <section
      className={chrome ? css.card : css.bare}
      aria-label="Verify claims and earn dB"
    >
      {chrome && (
        <div className={css.headerRow}>
          <span className={css.title}>{heading}</span>
          <span className={css.subtitle}>{subheading}</span>
        </div>
      )}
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
    case "eth-balance":
    case "ens":
      return "⟠";
    case "erc20":
      return "◈";
    case "erc721":
      return "🖼";
    case "ssh":
    case "ssh-ed25519":
    case "ssh-rsa":
      return "🔑";
    case "sale":
      return "🎟";
    case "supporter":
      return "🎗";
    case "mock":
    case "zkpassport":
      return info.type === "2" ? "🔞" : "📍";
  }
}
