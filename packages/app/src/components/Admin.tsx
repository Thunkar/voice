import { useCallback, useEffect, useState } from "react";

import type { Deployment, OidcProviderName } from "../aztec/deployment.ts";
import type { VoiceClient } from "../aztec/voice_client.ts";
import type { AdminClient, ConfigValues, VoiceStats } from "../aztec/admin_client.ts";
import { humanizeError } from "../aztec/errors.ts";
import * as css from "./Admin.css.ts";

const CONFIG_FIELDS: Array<{ key: keyof ConfigValues; label: string }> = [
  { key: "post_price", label: "post price (dB)" },
  { key: "reply_price", label: "reply price (dB)" },
  { key: "upvote_price", label: "upvote price (dB)" },
  { key: "author_share_bps", label: "author share (bps)" },
  { key: "register_grant", label: "register grant (dB)" },
  { key: "wei_per_db", label: "wei per dB" },
];

function fmtWei(wei: bigint): string {
  const fj = Number(wei / 10n ** 12n) / 1e6;
  return `${fj.toFixed(3)} FJ`;
}

/**
 * The operator's cockpit: solvency + supply + registry + anchor monitoring
 * (permissionless), and the admin actions (config scheduling, JWKS rotation,
 * root attestation, verifier registration, dev grants) once unlocked with
 * VOICE_ADMIN_SECRET.
 */
export function Admin({
  deployment,
  client,
  onClose,
}: {
  deployment: Deployment;
  client: VoiceClient;
  onClose: () => void;
}) {
  const [stats, setStats] = useState<VoiceStats | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [admin, setAdmin] = useState<AdminClient | null>(null);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [rootHex, setRootHex] = useState("");
  const [grantTo, setGrantTo] = useState("");
  const [grantAmount, setGrantAmount] = useState("100");

  const refresh = useCallback(async () => {
    setStatsError(null);
    try {
      const s = await client.getStats();
      setStats(s);
      setConfig(
        Object.fromEntries(
          CONFIG_FIELDS.map(({ key }) => [key, s.currentConfig[key].toString()]),
        ),
      );
    } catch (err) {
      setStatsError(humanizeError(err));
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = useCallback(
    async (label: string, fn: () => Promise<string | void>) => {
      setBusy(label);
      setError(null);
      setMessage(null);
      try {
        const note = await fn();
        setMessage(note ?? `${label}: done`);
        await refresh();
      } catch (err) {
        setError(humanizeError(err));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const unlock = () =>
    run("unlock", async () => {
      const unlocked = await client.unlockAdmin(secret);
      if (!unlocked) throw new Error("That secret does not derive the on-chain admin account");
      setAdmin(unlocked);
      setSecret("");
      return `admin unlocked: ${unlocked.address.toString().slice(0, 12)}…`;
    });

  const ratio =
    stats && stats.liabilityWei > 0n
      ? Number((stats.reserveWei * 1000n) / stats.liabilityWei) / 1000
      : null;

  return (
    <div className={css.shell}>
      <div className={css.headerRow}>
        <h2 className={css.title}>Operator dashboard</h2>
        <button className={css.linkButton} onClick={() => void refresh()} disabled={busy !== null}>
          ↻ refresh
        </button>
        <button className={css.linkButton} onClick={onClose} data-testid="admin-close">
          ← back to the feed
        </button>
      </div>

      {statsError && <div className={css.error}>{statsError}</div>}

      {stats && (
        <>
          <section className={css.cards} aria-label="Solvency and supply">
            <div className={css.card}>
              <span className={css.cardLabel}>reserve</span>
              <span className={css.cardValue} data-testid="stat-reserve">
                {fmtWei(stats.reserveWei)}
              </span>
              <span className={css.cardHint}>Voice's public Fee Juice</span>
            </div>
            <div className={css.card}>
              <span className={css.cardLabel}>implied liability</span>
              <span className={css.cardValue}>{fmtWei(stats.liabilityWei)}</span>
              <span className={css.cardHint}>
                {stats.circulating.toString()} dB × wei_per_db
              </span>
            </div>
            <div className={css.card}>
              <span className={css.cardLabel}>coverage</span>
              <span
                className={ratio !== null && ratio < 1 ? css.cardValueBad : css.cardValue}
                data-testid="stat-coverage"
              >
                {ratio === null ? "∞" : `${(ratio * 100).toFixed(1)}%`}
              </span>
              <span className={css.cardHint}>reserve / liability</span>
            </div>
            <div className={css.card}>
              <span className={css.cardLabel}>supply</span>
              <span className={css.cardValue}>
                {stats.minted.toString()} / {stats.burned.toString()}
              </span>
              <span className={css.cardHint}>minted / burned dB</span>
            </div>
            <div className={css.card}>
              <span className={css.cardLabel}>latest anchor</span>
              <span className={css.cardValue}>
                {stats.latestAnchor ? `L1 #${stats.latestAnchor.blockNumber}` : "none"}
              </span>
              <span className={css.cardHint}>
                {stats.latestAnchor ? `${stats.latestAnchor.count} anchored` : "post one!"}
              </span>
            </div>
          </section>

          <section className={css.panel} aria-label="Verifier registry">
            <h3 className={css.panelTitle}>Claim registry</h3>
            <ul className={css.registry}>
              {stats.verifierStatus.map((v) => (
                <li key={v.type} className={css.registryRow}>
                  <span className={v.registered ? css.ok : css.bad}>
                    {v.registered ? "●" : "○"}
                  </span>
                  <span className={css.registryName}>
                    {v.type} · {v.name}
                  </span>
                  <span className={css.registryReward}>
                    {v.reward !== null ? `+${v.reward} dB` : "not registered"}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className={css.panel} aria-label="Economics">
            <h3 className={css.panelTitle}>
              Economics{" "}
              {stats.scheduledConfig.pending && (
                <span className={css.pendingTag}>
                  change pending · effective{" "}
                  {new Date(stats.scheduledConfig.effectiveAt).toLocaleString()}
                </span>
              )}
            </h3>
            <div className={css.configGrid}>
              {CONFIG_FIELDS.map(({ key, label }) => (
                <label className={css.configField} key={key}>
                  <span className={css.configLabel}>{label}</span>
                  <input
                    className={css.input}
                    value={config[key] ?? ""}
                    disabled={!admin}
                    inputMode="numeric"
                    onChange={(e) =>
                      setConfig({ ...config, [key]: e.target.value.replace(/[^0-9]/g, "") })
                    }
                  />
                  {stats.scheduledConfig.pending &&
                    stats.scheduledConfig.config[key] !== stats.currentConfig[key] && (
                      <span className={css.configPending}>
                        → {stats.scheduledConfig.config[key].toString()}
                      </span>
                    )}
                </label>
              ))}
            </div>
            {admin && (
              <button
                className={css.action}
                disabled={busy !== null}
                onClick={() =>
                  void run("schedule config", async () => {
                    await admin.setConfig(
                      Object.fromEntries(
                        CONFIG_FIELDS.map(({ key }) => [key, BigInt(config[key] || "0")]),
                      ) as unknown as ConfigValues,
                    );
                    return "config scheduled — effective after the on-chain delay (1 day)";
                  })
                }
                data-testid="schedule-config"
              >
                Schedule config change
              </button>
            )}
          </section>
        </>
      )}

      {!admin ? (
        <section className={css.panel} aria-label="Unlock admin">
          <h3 className={css.panelTitle}>Admin actions</h3>
          <div className={css.row}>
            <input
              className={css.input}
              type="password"
              placeholder="VOICE_ADMIN_SECRET (0x…)"
              aria-label="Admin secret"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              data-testid="admin-secret"
            />
            <button
              className={css.action}
              disabled={secret.length === 0 || busy !== null}
              onClick={() => void unlock()}
              data-testid="admin-unlock"
            >
              Unlock
            </button>
          </div>
          <p className={css.hint}>
            The secret never leaves this device — it re-derives the admin account in the
            in-browser wallet.
          </p>
        </section>
      ) : (
        <>
          <section className={css.panel} aria-label="JWKS rotation">
            <h3 className={css.panelTitle}>JWKS keys</h3>
            <p className={css.hint}>
              Fetch each provider's live signing keys and attest the missing ones
              (init-once per key; rotated-out keys stay valid — known v1 tradeoff).
            </p>
            <div className={css.row}>
              {(deployment.claims
                .filter((c) => c.kind === "oidc" && c.provider)
                .map((c) => c.provider!) as OidcProviderName[]).map((p) => (
                <button
                  key={p}
                  className={css.action}
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`refresh ${p} keys`, async () => {
                      const added = await admin.refreshJwksKeys(p);
                      return added === 0
                        ? `${p}: all keys already attested`
                        : `${p}: attested ${added} new key(s)`;
                    })
                  }
                >
                  refresh {p}
                </button>
              ))}
            </div>
          </section>

          <section className={css.panel} aria-label="State roots">
            <h3 className={css.panelTitle}>Attest a cross-chain state root</h3>
            <p className={css.hint}>
              Only for chains this rollup does not settle on — same-chain proofs use the
              trustless anchor.
            </p>
            <div className={css.row}>
              <input
                className={css.input}
                placeholder="0x… (32-byte state root)"
                aria-label="State root hex"
                value={rootHex}
                onChange={(e) => setRootHex(e.target.value)}
              />
              <button
                className={css.action}
                disabled={rootHex.length === 0 || busy !== null}
                onClick={() =>
                  void run("attest root", async () => {
                    await admin.attestStateRoot(rootHex);
                    setRootHex("");
                  })
                }
              >
                Attest
              </button>
            </div>
          </section>

          {deployment.network === "local" && (
            <section className={css.panel} aria-label="Dev faucet">
              <h3 className={css.panelTitle}>Dev faucet (grant)</h3>
              <div className={css.row}>
                <input
                  className={css.input}
                  placeholder="0x… (aztec account)"
                  aria-label="Grant recipient"
                  value={grantTo}
                  onChange={(e) => setGrantTo(e.target.value)}
                />
                <input
                  className={css.inputSmall}
                  aria-label="Grant amount"
                  value={grantAmount}
                  inputMode="numeric"
                  onChange={(e) => setGrantAmount(e.target.value.replace(/[^0-9]/g, ""))}
                />
                <button
                  className={css.action}
                  disabled={grantTo.length === 0 || busy !== null}
                  onClick={() =>
                    void run("grant", async () => {
                      await admin.grant(grantTo, BigInt(grantAmount || "0"));
                    })
                  }
                >
                  Grant dB
                </button>
              </div>
            </section>
          )}
        </>
      )}

      {busy && <div className={css.status}>{busy}…</div>}
      {message && <div className={css.okBanner} data-testid="admin-message">{message}</div>}
      {error && <div className={css.error} role="alert">{error}</div>}
    </div>
  );
}
