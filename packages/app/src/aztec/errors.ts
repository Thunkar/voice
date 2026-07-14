/**
 * Turns raw chain/simulation errors into something a person can act on.
 * Contract asserts arrive embedded in long simulation traces — match on the
 * assert message, not the wrapper.
 */

const RULES: Array<{ pattern: RegExp; message: string }> = [
  { pattern: /Registration requires a claim/i, message: "This network has no free signups — verify a claim to join." },
  { pattern: /Insufficient dB balance/i, message: "Not enough dB for that. Top up or collect earnings first." },
  { pattern: /Message already exists/i, message: "That post collided with itself — try again." },
  { pattern: /Parent does not exist/i, message: "The post you're replying to doesn't exist (anymore?)." },
  { pattern: /Message does not exist/i, message: "That post doesn't exist." },
  { pattern: /No profile registered/i, message: "You need a pseudonym first." },
  { pattern: /Earnings changed, retry sweep/i, message: "Someone upvoted while collecting — try collecting again." },
  { pattern: /No earnings to sweep|Nothing to sweep/i, message: "Nothing to collect on that post yet." },
  { pattern: /Attribution does not match claim|No such claim to attribute/i, message: "You don't hold the badge you tried to flash." },
  { pattern: /Balance below claimed threshold/i, message: "That wallet doesn't hold the claimed amount." },
  { pattern: /Signature does not match proven account|Claim value does not match signer address/i, message: "The wallet signature doesn't match the claimed address." },
  { pattern: /Signer does not own this ENS name/i, message: "That wallet doesn't own this ENS name." },
  { pattern: /Unknown JWKS key/i, message: "The sign-in key isn't attested on-chain (keys may have rotated — contact the operator)." },
  { pattern: /uninitialized PublicImmutable/i, message: "That claim isn't available here (verifier or anchor not set up)." },
  // Nullifier collisions: the tx double-spends something one-shot. Which one
  // depends on what the user did; the caller can prepend context.
  { pattern: /[Nn]ullifier|[Ee]xists|dropped_duplicate/, message: "Already done — this action is one-shot (name taken, already upvoted, or claim already used)." },
  { pattern: /Popup blocked/i, message: "Your browser blocked the sign-in popup — allow popups and retry." },
  { pattern: /Sign-in window closed/i, message: "Sign-in was cancelled." },
  { pattern: /Sign-in timed out/i, message: "Sign-in timed out — finish in the popup, or allow popups and retry." },
  { pattern: /Failed to fetch|NetworkError|ECONNREFUSED/i, message: "Can't reach the network — is the node up?" },
];

export function humanizeError(err: unknown, fallbackPrefix = ""): string {
  const raw = err instanceof Error ? err.message : String(err);
  for (const { pattern, message } of RULES) {
    if (pattern.test(raw)) return message;
  }
  // Unknown: keep it short — the full trace is in the console.
  console.error("voice: unhandled error", err);
  const firstLine = raw.split("\n")[0].slice(0, 200);
  return fallbackPrefix ? `${fallbackPrefix}: ${firstLine}` : firstLine;
}
