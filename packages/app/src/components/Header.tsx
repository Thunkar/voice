import { useState } from "react";

import type { BadgeInfo } from "../aztec/voice_client.ts";
import * as css from "./Header.css.ts";

export function Header({
  network,
  networks,
  onNetworkChange,
  handle,
  badges,
  balance,
  address,
  pendingEarnings = 0n,
  onCollect,
  onExport,
  onGetDb,
}: {
  network: string;
  /** All deployed networks — renders a switcher when more than one exists. */
  networks?: string[];
  onNetworkChange?: (network: string) => void;
  handle: string | null;
  badges: BadgeInfo[];
  balance: bigint | null;
  /** Total uncollected earnings across your posts; shows a "collect" button. */
  pendingEarnings?: bigint;
  /** Collect all your pots into your balance (one sponsored tx). */
  onCollect?: () => void;
  /** Connected account address (full `0x…`); renders a click-to-copy chip. This
   * is the exact string to paste into the SSH/ETH "Voice binds 0x…" binding. */
  address?: string | null;
  /** Returns the exported account JSON (null when nothing is stored). */
  onExport?: () => string | null;
  /** Opens the Get dB dialog (claims + top-up). */
  onGetDb?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [addrCopied, setAddrCopied] = useState(false);
  const orgBadge = badges.find((b) => b.kind === "oidc" && b.label.startsWith("🏢"));
  const otherBadges = badges.filter((b) => b !== orgBadge);

  const shortAddress = address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "";
  const copyAddress = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setAddrCopied(true);
      setTimeout(() => setAddrCopied(false), 1500);
    } catch {
      // clipboard unavailable — the full address is in the tooltip to select by hand
    }
  };

  const exportAccount = async () => {
    const json = onExport?.();
    if (!json) return;
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // clipboard unavailable — offer a download instead
      const blob = new Blob([json], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "voice-account.json";
      a.click();
      URL.revokeObjectURL(a.href);
    }
  };

  return (
    <header className={css.header}>
      <h1 className={css.logo}>
        Voice<span className={css.logoAccent}>.</span>
      </h1>
      {networks && networks.length > 1 && onNetworkChange ? (
        <select
          className={css.networkSelect}
          value={network}
          onChange={(e) => onNetworkChange(e.target.value)}
          title="Switch network"
          data-testid="network-switcher"
        >
          {networks.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      ) : (
        <span className={css.network}>{network}</span>
      )}
      {handle && <span className={css.handle}>@{handle}</span>}
      {address && (
        <button
          className={css.addressButton}
          onClick={() => void copyAddress()}
          title={`Copy your account address — paste it into the "Voice binds 0x…" signing command\n${address}`}
          aria-label="Copy account address"
          data-testid="copy-address"
        >
          {addrCopied ? "copied ✓" : `⎘ ${shortAddress}`}
        </button>
      )}
      {orgBadge && (
        <span className={css.org} data-testid="org-badge" title="Verified workplace">
          {orgBadge.label}
        </span>
      )}
      {otherBadges.map((b) => (
        <span className={css.badge} key={b.type.toString()} title="Verified claim">
          {b.label}
        </span>
      ))}
      <span className={css.spacer} />
      {handle && onExport && (
        <button
          className={css.exportButton}
          onClick={() => void exportAccount()}
          title="Copy your account key — the ONLY way to recover this pseudonym if the browser storage is cleared"
          aria-label="Export account key"
          data-testid="export-button"
        >
          {copied ? "copied ✓" : "⎘ backup"}
        </button>
      )}
      {pendingEarnings > 0n && onCollect && (
        <button
          className={css.collect}
          onClick={onCollect}
          title="Collect all your posts' earnings into your balance"
          data-testid="collect-button"
        >
          collect {pendingEarnings.toString()} dB
        </button>
      )}
      {handle && onGetDb && (
        <button
          className={css.getDb}
          onClick={onGetDb}
          title="Earn dB by proving something about yourself, or buy it with Fee Juice"
          data-testid="get-db-open"
        >
          Get dB
        </button>
      )}
      {balance !== null && (
        <span
          className={css.balance}
          data-testid="balance"
          title="Decibels — the only way to be heard is to spend them"
        >
          {balance.toString()} dB
        </span>
      )}
    </header>
  );
}
