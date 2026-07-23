import { useEffect, useRef, useState } from "react";

import type { FeedPost } from "../aztec/voice_client.ts";
import * as css from "./Feed.css.ts";

/** A claim the viewer can flash on an upvote: its type + the value to prove. */
export interface AttributableClaim {
  type: bigint;
  value: bigint;
  label: string;
}

/** "2m ago" style relative times; falls back to the block number. */
function relativeTime(timestamp: number | null, blockNumber: number): string {
  if (timestamp === null) return `block #${blockNumber}`;
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

/** The public event log, rendered. No server involved — ever. */
export function Feed({
  posts,
  upvotePrice,
  busyId,
  actionError,
  onUpvote,
  onAuthorClick,
  myClaims = [],
  readOnly = false,
}: {
  posts: FeedPost[];
  upvotePrice: string;
  busyId: string | null;
  /** Error from the last upvote/sweep, anchored to the post it happened on. */
  actionError?: { id: string; message: string } | null;
  /** Attribution is mandatory: every upvote flashes ≥1 of the viewer's claims. */
  onUpvote: (messageId: bigint, attributions: { type: bigint; value: bigint }[]) => void;
  onAuthorClick?: (pseudonymId: bigint) => void;
  /** The viewer's attachable claims — populates the "upvote as…" picker. */
  myClaims?: AttributableClaim[];
  readOnly?: boolean;
}) {
  // Which post's attribution picker is open (only one at a time).
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  // Selected claim types (as strings), remembered across posts for the session.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Seed the selection once with the first badge, then leave it to the user.
  const seeded = useRef(false);
  useEffect(() => {
    if (!seeded.current && myClaims.length > 0) {
      seeded.current = true;
      setSelected(new Set([myClaims[0].type.toString()]));
    }
  }, [myClaims]);

  const toggle = (type: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });

  const selectedCount = myClaims.filter((c) => selected.has(c.type.toString())).length;

  const confirmUpvote = (messageId: bigint) => {
    const attributions = myClaims
      .filter((c) => selected.has(c.type.toString()))
      .map((c) => ({ type: c.type, value: c.value }));
    if (attributions.length === 0) return; // attribution is mandatory
    onUpvote(messageId, attributions);
    setPickerFor(null);
  };

  if (posts.length === 0) {
    return <div className={css.empty}>Nothing here yet. Be the first voice.</div>;
  }
  return (
    <div className={css.list} data-testid="feed" role="feed">
      {posts.map((p) => {
        const id = p.messageId.toString();
        const canUpvote = !readOnly && !p.mine && !p.upvotedByMe && !p.pending;
        return (
          <article
            className={`${css.card} ${p.pending ? css.pendingCard : ""}`}
            key={id}
            data-testid="post"
          >
            <div className={css.meta}>
              <button
                className={css.author}
                onClick={() => onAuthorClick?.(p.pseudonymId)}
                title={`Show only @${p.author}'s posts`}
              >
                @{p.author}
              </button>
              {p.authorBadges.map((b) => (
                <span className={css.orgBadge} key={b.type.toString()} title="Verified claim">
                  {b.label}
                </span>
              ))}
              {p.mine && <span className={css.mine}>you</span>}
              <span className={css.block} title={p.pending ? "sending…" : `block #${p.blockNumber} · ${p.txHash}`}>
                {p.pending ? "sending…" : relativeTime(p.timestamp, p.blockNumber)}
              </span>
            </div>
            <p className={css.content}>{p.content}</p>
            <div className={css.actions}>
              <div className={css.upvoteWrap}>
                <button
                  className={`${css.upvote} ${p.upvotedByMe ? css.upvoted : ""}`}
                  disabled={!canUpvote || busyId !== null}
                  onClick={() => setPickerFor(pickerFor === id ? null : id)}
                  aria-label={`Upvote, costs ${upvotePrice} dB`}
                  title={
                    readOnly
                      ? "Register to upvote"
                      : p.mine
                        ? "That would be a bit much"
                        : p.upvotedByMe
                          ? "Already upvoted"
                          : `Upvote · ${upvotePrice} dB · flashes one of your badges`
                  }
                  data-testid="upvote-button"
                >
                  ▲ {p.upvotes}
                  {p.upvotedByMe && <span className={css.upvotedMark}> ✓</span>}
                </button>
                {pickerFor === id && canUpvote && (
                  <div className={css.picker} role="menu" data-testid="attribution-picker">
                    {myClaims.length === 0 ? (
                      <span className={css.pickerEmpty}>Prove a claim to upvote</span>
                    ) : (
                      <>
                        <span className={css.pickerHead}>upvote as… (pick ≥ 1)</span>
                        {myClaims.map((c) => (
                          <label className={css.pickerRow} key={c.type.toString()}>
                            <input
                              type="checkbox"
                              checked={selected.has(c.type.toString())}
                              onChange={() => toggle(c.type.toString())}
                            />
                            {c.label}
                          </label>
                        ))}
                        <button
                          className={css.pickerConfirm}
                          disabled={selectedCount === 0 || busyId !== null}
                          onClick={() => confirmUpvote(p.messageId)}
                          data-testid="upvote-confirm"
                        >
                          upvote · {upvotePrice} dB
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              {p.attributions.length > 0 && (
                <span className={css.anon} data-testid="attributions">
                  {p.attributions.join(" · ")} liked this
                </span>
              )}
              {p.mine && p.earnings > 0n && (
                <span className={css.anon} data-testid="earning" title="Collect from the header button">
                  +{p.earnings.toString()} dB uncollected
                </span>
              )}
              {busyId === id && <span className={css.anon}>sending…</span>}
            </div>
            {actionError?.id === id && (
              <div className={css.postError} role="alert" data-testid="post-error">
                {actionError.message}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
