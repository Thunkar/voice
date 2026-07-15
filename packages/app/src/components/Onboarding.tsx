import { useState } from "react";

import type { Deployment } from "../aztec/deployment.ts";
import { isClaimGated } from "../aztec/deployment.ts";
import type { ClaimStatus, VerifyPhase } from "../aztec/voice_client.ts";
import { Claims, type ClaimActions } from "./Claims.tsx";
import * as css from "./Onboarding.css.ts";

const PHASE_LABEL: Partial<Record<VerifyPhase, string>> = {
  signin: "waiting for sign-in…",
  keys: "fetching provider keys…",
  witness: "reading your token in zero knowledge…",
  prove: "proving (this stays on your device)…",
  send: "registering with the sponsored tx…",
  sign: "sign the binding message in your wallet…",
};

/**
 * Pick a handle and join. Where the network runs a faucet (local), one
 * sponsored tx does it; on claim-gated networks a verifiable claim IS the
 * signup — its reward funds your first posts. Any claim works (Google, an
 * Ethereum address/balance, ENS, a token, or a GitHub SSH key), so the same
 * Claims panel drives registration in "register mode".
 */
export function Onboarding({
  deployment,
  busy,
  phase,
  activeType,
  error,
  address,
  onRegister,
  registerActions,
  onImport,
}: {
  deployment: Deployment;
  busy: boolean;
  phase: VerifyPhase | null;
  /** Which claim type is mid-flight (matches `phase`) — for the Claims panel. */
  activeType: string | null;
  error: string | null;
  /** Connected account address — shown in the SSH signing command. */
  address: string;
  onRegister: (name: string) => void;
  /** Builds register-with-claim actions bound to the chosen handle. */
  registerActions: (name: string) => ClaimActions;
  onImport: (json: string) => void;
}) {
  const [name, setName] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const valid = /^[a-z0-9_]{3,30}$/.test(name);
  const gated = isClaimGated(deployment);
  const working = busy || phase !== null;

  // Registration shows every claim the network offers as a way in (none claimed
  // yet — there's no pseudonym).
  const registerClaims: ClaimStatus[] = deployment.claims.map((info) => ({
    info,
    value: 0n,
    label: null,
  }));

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
        <>
          {!valid && (
            <span className={css.hint}>pick a handle above, then prove a claim to join ↓</span>
          )}
          <Claims
            claims={registerClaims}
            phase={phase}
            activeType={activeType}
            error={error}
            address={address}
            actions={registerActions(name)}
            disabled={!valid || working}
            heading="Prove one thing to join"
            subheading="your claim's reward funds your first posts — Voice pays the fee"
          />
        </>
      )}
      {!gated && phase && PHASE_LABEL[phase] && (
        <span className={css.status}>{PHASE_LABEL[phase]}</span>
      )}
      {!gated && busy && !phase && (
        <span className={css.status}>Proving + sending the sponsored tx…</span>
      )}
      {!gated && error && (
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
