/**
 * Local OIDC stub — a minimal "Sign in with Google" stand-in for development
 * and e2e. Speaks just enough of the OIDC implicit flow:
 *
 *   GET /authorize?redirect_uri=…&nonce=…&state=…
 *     → sign-in page (pick/type an email)
 *     → 302 to `${redirect_uri}#id_token=…&state=…`
 *   GET /jwks → the stub's public key (JWKS format)
 *
 * id_tokens are Google-shaped RS256 JWTs signed with the persistent stub key
 * (.oidc-stub/key.pem) that `npm run deploy` attests with the OrgVerifier.
 * `sub` is derived deterministically from the email, so signing in with the
 * same email twice yields the same Google identity — which is exactly what
 * the claim nullifier needs to be tested against.
 *
 *   node scripts/oidc-stub.ts   # listens on :8677
 */
import { createServer } from "node:http";
import { createSign, createHash } from "node:crypto";

import { getOrCreateStubKey } from "./oidc_stub_key.ts";

const PORT = Number(process.env.OIDC_STUB_PORT ?? 8677);
const keys = getOrCreateStubKey();

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function signJwt(payload: object): string {
  const header = { alg: "RS256", typ: "JWT", kid: "voice-oidc-stub" };
  const signedData = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signedData);
  return `${signedData}.${b64url(signer.sign(keys.privateKey))}`;
}

function issueIdToken(email: string, nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  // Deterministic per-email subject, like a stable Google account id.
  const sub = BigInt("0x" + createHash("sha256").update(email).digest("hex").slice(0, 16))
    .toString()
    .padStart(20, "1");
  return signJwt({
    iss: `http://localhost:${PORT}`,
    aud: "voice-dev",
    sub,
    hd: email.split("@")[1],
    email,
    email_verified: true,
    nonce,
    iat: now,
    exp: now + 3600,
  });
}

const page = (redirectUri: string, nonce: string, state: string) => `<!doctype html>
<html><head><title>Sign in — Voice OIDC stub</title>
<style>
  body { font-family: system-ui; background:#f1f3f4; display:grid; place-items:center; height:100vh; margin:0 }
  .card { background:#fff; border:1px solid #dadce0; border-radius:8px; padding:40px; width:340px }
  h1 { font-size:22px; font-weight:500; margin:0 0 6px } p { color:#5f6368; font-size:14px; margin:0 0 22px }
  input { width:100%; box-sizing:border-box; padding:12px; font-size:15px; border:1px solid #dadce0; border-radius:4px; margin-bottom:18px }
  button { background:#1a73e8; color:#fff; border:none; border-radius:4px; padding:10px 24px; font-size:14px; cursor:pointer; float:right }
</style></head><body>
<div class="card">
  <h1>Sign in</h1>
  <p>Voice OIDC stub — pretends to be Google</p>
  <form method="GET" action="/complete">
    <input type="hidden" name="redirect_uri" value="${redirectUri}" />
    <input type="hidden" name="nonce" value="${nonce}" />
    <input type="hidden" name="state" value="${state}" />
    <input name="email" type="email" placeholder="you@yourcompany.com" value="grego@aztec-labs.com" data-testid="stub-email" />
    <button type="submit" data-testid="stub-continue">Continue</button>
  </form>
</div></body></html>`;

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  if (url.pathname === "/authorize") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      page(
        url.searchParams.get("redirect_uri") ?? "",
        url.searchParams.get("nonce") ?? "",
        url.searchParams.get("state") ?? "",
      ),
    );
  } else if (url.pathname === "/complete") {
    const email = url.searchParams.get("email")!;
    const nonce = url.searchParams.get("nonce")!;
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const state = url.searchParams.get("state") ?? "";
    const idToken = issueIdToken(email, nonce);
    res.writeHead(302, {
      location: `${redirectUri}#id_token=${idToken}&state=${encodeURIComponent(state)}`,
    });
    res.end();
  } else if (url.pathname === "/jwks") {
    // CORS + CORP: the app is cross-origin-isolated (COEP require-corp), so a
    // cross-origin fetch needs both. Real Google's JWKS endpoint is CORS-open.
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    });
    res.end(JSON.stringify({ keys: [keys.publicKey.export({ format: "jwk" })] }));
  } else if (url.pathname === "/health") {
    res.writeHead(200);
    res.end("ok");
  } else {
    res.writeHead(404);
    res.end();
  }
}).listen(PORT, () => console.log(`OIDC stub listening on http://localhost:${PORT}`));
