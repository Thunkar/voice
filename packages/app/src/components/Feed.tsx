import type { FeedPost } from "../aztec/voice_client.ts";
import * as css from "./Feed.css.ts";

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
  onSweep,
  onAuthorClick,
  myOrg = null,
  readOnly = false,
}: {
  posts: FeedPost[];
  upvotePrice: string;
  busyId: string | null;
  /** Error from the last upvote/sweep, anchored to the post it happened on. */
  actionError?: { id: string; message: string } | null;
  onUpvote: (messageId: bigint, attributed: boolean) => void;
  onSweep?: (nonce: bigint, amount: bigint) => void;
  onAuthorClick?: (pseudonymId: bigint) => void;
  /** The viewer's org badge, if any — enables attributed upvotes. */
  myOrg?: string | null;
  readOnly?: boolean;
}) {
  if (posts.length === 0) {
    return <div className={css.empty}>Nothing here yet. Be the first voice.</div>;
  }
  return (
    <div className={css.list} data-testid="feed" role="feed">
      {posts.map((p) => {
        const id = p.messageId.toString();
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
              <button
                className={`${css.upvote} ${p.upvotedByMe ? css.upvoted : ""}`}
                disabled={readOnly || p.mine || p.upvotedByMe || p.pending || busyId !== null}
                onClick={() => onUpvote(p.messageId, false)}
                aria-label={`Upvote anonymously, costs ${upvotePrice} dB`}
                title={
                  readOnly
                    ? "Register to upvote"
                    : p.mine
                      ? "That would be a bit much"
                      : p.upvotedByMe
                        ? "Already upvoted"
                        : `Upvote anonymously · ${upvotePrice} dB`
                }
                data-testid="upvote-button"
              >
                ▲ {p.upvotes}
                {p.upvotedByMe && <span className={css.upvotedMark}> ✓</span>}
              </button>
              {myOrg && !p.mine && !p.upvotedByMe && !readOnly && (
                <button
                  className={css.upvote}
                  disabled={busyId !== null}
                  onClick={() => onUpvote(p.messageId, true)}
                  aria-label={`Upvote as someone from ${myOrg}, costs ${upvotePrice} dB`}
                  title={`Upvote as "someone from ${myOrg}" · ${upvotePrice} dB`}
                  data-testid="upvote-attributed-button"
                >
                  ▲ 🏢
                </button>
              )}
              {p.attributions.length > 0 && (
                <span className={css.anon} data-testid="attributions">
                  {p.attributions.join(" · ")} liked this
                </span>
              )}
              {p.mine && p.earnings > 0n && onSweep && (
                <button
                  className={css.collect}
                  disabled={busyId !== null}
                  onClick={() => onSweep(p.nonce, p.earnings)}
                  title="Collect this post's earnings into your balance"
                  data-testid="sweep-button"
                >
                  collect {p.earnings.toString()} dB
                </button>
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
