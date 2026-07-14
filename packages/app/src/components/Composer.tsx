import { useState } from "react";
import * as css from "./Composer.css.ts";

const MAX_BYTES = 310; // CONTENT_FIELDS * 31

export function Composer({
  price,
  balance,
  busy,
  error,
  onPost,
}: {
  price: string;
  balance: bigint;
  busy: boolean;
  error: string | null;
  onPost: (content: string) => void;
}) {
  const [content, setContent] = useState("");
  const bytes = new TextEncoder().encode(content).length;
  const affordable = balance >= BigInt(price);
  const valid = bytes > 0 && bytes <= MAX_BYTES;

  return (
    <div className={css.card}>
      <textarea
        className={css.textarea}
        placeholder="Say it loud. Nobody knows it's you — unless you told them."
        value={content}
        onChange={(e) => setContent(e.target.value)}
        data-testid="composer-input"
      />
      <div className={css.row}>
        <span className={css.price}>
          {bytes}/{MAX_BYTES} bytes · costs {price} dB
          {!affordable && " — not enough dB"}
        </span>
        <button
          className={css.button}
          disabled={!valid || !affordable || busy}
          onClick={() => {
            onPost(content);
            setContent("");
          }}
          data-testid="post-button"
        >
          {busy ? "Publishing…" : `Post · ${price} dB`}
        </button>
      </div>
      {error && <span className={css.error}>{error}</span>}
    </div>
  );
}
