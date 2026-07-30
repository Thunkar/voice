import type { ClaimStatus } from "../aztec/voice_client.ts";
import * as css from "./Proven.css.ts";

/** Every claim already attached to the pseudonym — badges, and what they paid. */
export function provenClaims(claims: ClaimStatus[]): ClaimStatus[] {
  return claims.filter((c) => c.value !== 0n);
}

export function Proven({
  claims,
  justProven = null,
}: {
  claims: ClaimStatus[];
  /** Claim type just earned — called out until the user picks a lane themselves. */
  justProven?: string | null;
}) {
  const proven = provenClaims(claims);

  if (proven.length === 0) {
    return (
      <span className={css.empty}>
        Nothing proven yet — start on <strong>Prove it</strong>.
      </span>
    );
  }

  return (
    <ul className={css.list} data-testid="proven-list">
      {proven.map((c) => {
        const isNew = c.info.type === justProven;
        return (
          <li
            className={isNew ? css.rowNew : css.row}
            key={c.info.type}
            data-testid="proven-claim"
          >
            <span className={css.label}>{c.label ?? c.info.name}</span>
            {isNew && <span className={css.fresh}>just proven</span>}
            {c.info.reward !== "0" && (
              <span className={css.reward}>+{c.info.reward} dB</span>
            )}
            <span className={css.check} aria-label="proven">
              ✓
            </span>
          </li>
        );
      })}
    </ul>
  );
}
