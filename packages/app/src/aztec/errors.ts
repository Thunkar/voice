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
  // zkPassport verifier asserts. These mention "nullifier"/"scope" but are NOT
  // collisions — they must be matched BEFORE the collision rule below (and kept
  // out of its pattern), or a real config mismatch reads as "already done".
  { pattern: /Unexpected nullifier type/i, message: "This passport doesn't match the network's zkPassport mode — a dev/sandbox deploy (ZKP_DEV_MODE=1) expects a ZKR mock passport, while a real passport needs a real-mode deploy (ZKP_DEV_MODE=0)." },
  { pattern: /Zero scoped nullifier/i, message: "The passport proof didn't yield a valid identifier — re-scan and try again." },
  { pattern: /Wrong service (scope|subscope)/i, message: "This passport proof was scoped to a different app." },
  // Nullifier collisions: the tx double-spends something one-shot. Which one
  // depends on what the user did; the caller can prepend context. Keep this
  // collision-specific — a bare /nullifier|exists/ swallows verifier asserts.
  { pattern: /dropped_duplicate|duplicate|nullifier collision|existing nullifier|already exists/i, message: "Already done — this action is one-shot (name taken, already upvoted, or claim already used)." },
  { pattern: /Popup blocked/i, message: "Your browser blocked the sign-in popup — allow popups and retry." },
  { pattern: /Sign-in window closed/i, message: "Sign-in was cancelled." },
  { pattern: /Sign-in timed out/i, message: "Sign-in timed out — finish in the popup, or allow popups and retry." },
  { pattern: /Failed to fetch|NetworkError|ECONNREFUSED/i, message: "Can't reach the network — is the node up?" },
];

export function humanizeError(err: unknown, fallbackPrefix = ""): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Always log the raw error, even when a rule matches. The friendly strings
  // deliberately drop detail, so without this a masked bug — e.g. a verifier
  // assert that merely mentions "nullifier" — vanishes with no trace to debug.
  console.error("voice: error", err);
  for (const { pattern, message } of RULES) {
    if (pattern.test(raw)) return message;
  }
  // Unknown: keep it short — the full trace is in the console (logged above).
  const firstLine = raw.split("\n")[0].slice(0, 200);
  return fallbackPrefix ? `${fallbackPrefix}: ${firstLine}` : firstLine;
}
