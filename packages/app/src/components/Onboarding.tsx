import { useState } from "react";

import type { Deployment, OidcProviderName } from "../aztec/deployment.ts";
import { isClaimGated } from "../aztec/deployment.ts";
import type { VerifyPhase } from "../aztec/voice_client.ts";
import { discoverEthWallets, type Eip1193Provider } from "../aztec/eth_claim.ts";
import * as css from "./Onboarding.css.ts";

const PHASE_LABEL: Partial<Record<VerifyPhase, string>> = {
  signin: "waiting for sign-in…",
  keys: "fetching provider keys…",
  witness: "reading your token in zero knowledge…",
  prove: "proving (this stays on your device)…",
  send: "registering with the sponsored tx…",
  sign: "sign the binding message in your wallet…",
};

const PROVIDER_LABEL: Record<OidcProviderName, string> = {
  google: "Google",
  microsoft: "Microsoft 365",
};

/**
 * Pick a handle and join. Where the network runs a faucet (local), one
 * sponsored tx does it; on claim-gated networks a verifiable claim IS the
 * signup — its reward funds your first posts.
 */
export function Onboarding({
  deployment,
  busy,
  phase,
  error,
  onRegister,
  onRegisterWithOidc,
  onRegisterWithEth,
  onImport,
}: {
  deployment: Deployment;
  busy: boolean;
  phase: VerifyPhase | null;
  error: string | null;
  onRegister: (name: string) => void;
  onRegisterWithOidc: (name: string, provider: OidcProviderName) => void;
  onRegisterWithEth: (name: string, provider: Eip1193Provider) => void;
  onImport: (json: string) => void;
}) {
  const [name, setName] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const valid = /^[a-z0-9_]{3,30}$/.test(name);
  const gated = isClaimGated(deployment);
  const working = busy || phase !== null;

  const oidcChoices = (Object.keys(PROVIDER_LABEL) as OidcProviderName[]).filter(
    (p) => deployment.oidc[p]?.clientId,
  );

  const registerWithEth = async () => {
    const wallets = await discoverEthWallets();
    if (wallets.length === 0) throw new Error("No Ethereum wallet found");
    onRegisterWithEth(name, wallets[0].provider);
  };

  return (
    <div className={css.card}>
      <h2 className={css.title}>Claim your voice</h2>
      {gated ? (
        <p className={css.blurb}>
          Your pseudonym is all anyone ever sees. This network has no free
          signups — <strong>prove one thing about yourself</strong> (on your
          device, in zero knowledge) and the claim's reward funds your first
          posts. Voice pays the network fee.
        </p>
      ) : (
        <p className={css.blurb}>
          Your pseudonym is all anyone ever sees — no email, no phone, no wallet
          address. Registering mints you{" "}
          <strong>{deployment.config.register_grant} dB</strong> to speak with,
          and Voice pays the network fee for you.
        </p>
      )}
      <div className={css.row}>
        <label className={css.srOnly} htmlFor="voice-handle">
          Pick a handle
        </label>
        <input
          id="voice-handle"
          className={css.input}
          placeholder="handle (a-z, 0-9, _)"
          value={name}
          maxLength={30}
          onChange={(e) => setName(e.target.value.toLowerCase())}
          onKeyDown={(e) => e.key === "Enter" && !gated && valid && !working && onRegister(name)}
          data-testid="handle-input"
        />
        {!gated && (
          <button
            className={css.button}
            disabled={!valid || working}
            onClick={() => onRegister(name)}
            data-testid="register-button"
          >
            {working ? "Registering…" : "Register"}
          </button>
        )}
      </div>
      {gated && (
        <div className={css.providerRow}>
          {oidcChoices.map((p) => (
            <button
              key={p}
              className={css.provider}
              disabled={!valid || working}
              onClick={() => onRegisterWithOidc(name, p)}
              data-testid={`register-${p}-button`}
            >
              {PROVIDER_LABEL[p]}
            </button>
          ))}
          <button
            className={css.provider}
            disabled={!valid || working}
            onClick={() => void registerWithEth().catch(() => {})}
            data-testid="register-eth-button"
          >
            ⟠ Ethereum
          </button>
          {oidcChoices.length === 0 && (
            <span className={css.hint}>
              (no identity providers configured — Ethereum only)
            </span>
          )}
        </div>
      )}
      {phase && PHASE_LABEL[phase] && <span className={css.status}>{PHASE_LABEL[phase]}</span>}
      {busy && !phase && <span className={css.status}>Proving + sending the sponsored tx…</span>}
      {error && (
        <span className={css.error} role="alert">
          {error}
        </span>
      )}
      <button className={css.importLink} onClick={() => setShowImport(!showImport)}>
        Already have a Voice account? Import it
      </button>
      {showImport && (
        <div className={css.importRow}>
          <input
            className={css.input}
            placeholder='{"secret":"0x…","salt":"0x…"}'
            aria-label="Exported account JSON"
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            data-testid="import-input"
          />
          <button
            className={css.button}
            disabled={importText.length === 0}
            onClick={() => onImport(importText)}
            data-testid="import-button"
          >
            Import
          </button>
        </div>
      )}
    </div>
  );
}
