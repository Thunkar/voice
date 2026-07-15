/**
 * SSHSIG parsing shared by the app (browser) and the integration test (node).
 *
 * Pure: `Buffer` (polyfilled in the browser via vite-plugin-node-polyfills),
 * `Fr`, and `@noble/curves` for Ed25519 point decompression — no
 * `node:crypto`/`node:child_process`, so it bundles for the app. The fingerprint
 * (SHA-256 of the wire pubkey) is computed by the caller with a platform hash
 * (viem in the app, node:crypto in tests) since it's only needed for the public
 * GitHub audit pre-check, not for the capsule the circuit checks.
 *
 * Two GitHub-supported key types are handled: `ecdsa-sha2-nistp256` (verified by
 * SshVerifier, claim type 15) and `ssh-ed25519` (SshEd25519Verifier, type 16).
 * Both re-derive everything in-circuit; these helpers turn a `ssh-keygen -Y sign`
 * blob into the per-curve capsule.
 */
import { Fr } from "@aztec/aztec.js/fields";
import { ed25519 } from "@noble/curves/ed25519";

/** The namespace the verifiers hard-code; the user must sign with `-n voice`. */
export const SSH_NAMESPACE = "voice";

/** NIST P-256 curve order. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

interface ParsedSshSigBase {
  namespace: string; // must equal SSH_NAMESPACE for the circuit to accept
  hashAlg: string; // "sha512"
  pubkeyWire: Buffer; // ssh-wire public key — SHA-256 is the fingerprint
}

/** P-256: pubkey (x,y) + signature (r,s), all 32-byte big-endian, low-s. */
export interface ParsedEcdsaSig extends ParsedSshSigBase {
  keyType: "ecdsa-sha2-nistp256";
  x: Buffer;
  y: Buffer;
  r: Buffer;
  s: Buffer;
}

/** Ed25519: compressed 32-byte pubkey A + signature (R compressed, S LE scalar). */
export interface ParsedEd25519Sig extends ParsedSshSigBase {
  keyType: "ssh-ed25519";
  pubkey: Buffer; // 32-byte compressed A
  sigR: Buffer; // 32-byte compressed R
  sigS: Buffer; // 32-byte little-endian scalar S
}

/** RSA (rsa-sha2-512): public modulus n + the raw signature s (both big-endian,
 * mpint sign byte stripped). Exponent is always 65537 for GitHub/ssh-keygen. */
export interface ParsedRsaSig extends ParsedSshSigBase {
  keyType: "ssh-rsa";
  n: Buffer; // modulus, big-endian, k = modBits/8 bytes
  sig: Buffer; // RSA signature s, big-endian, k bytes
  modBits: number; // 2048 | 3072 | 4096 — the app routes by this
}

export type ParsedSshSig = ParsedEcdsaSig | ParsedEd25519Sig | ParsedRsaSig;

/** Minimal SSH-wire reader (uint32-BE length-prefixed strings). */
function sshReader(buf: Buffer) {
  let o = 0;
  return {
    u32() {
      const v = buf.readUInt32BE(o);
      o += 4;
      return v;
    },
    str() {
      const n = buf.readUInt32BE(o);
      o += 4;
      const r = buf.subarray(o, o + n);
      o += n;
      return r;
    },
    bytes(n: number) {
      const r = buf.subarray(o, o + n);
      o += n;
      return r;
    },
  };
}

/** SSH `mpint` (signed big-endian) -> fixed 32-byte big-endian. */
function mpintTo32(b: Buffer): Buffer {
  let v = b;
  while (v.length > 32 && v[0] === 0x00) v = v.subarray(1); // strip sign byte(s)
  if (v.length > 32) throw new Error("mpint exceeds 32 bytes");
  const out = Buffer.alloc(32);
  v.copy(out, 32 - v.length);
  return out;
}

/** Strip leading zero bytes from an SSH `mpint` (its sign byte for a value whose
 * top bit is set) — leaving the minimal big-endian magnitude. */
function stripLeadingZeros(b: Buffer): Buffer {
  let v = b;
  while (v.length > 1 && v[0] === 0x00) v = v.subarray(1);
  return Buffer.from(v);
}

/** Normalize s to low-s (s <= n/2) — Noir's verify_signature rejects high-s and
 * OpenSSH does not enforce it. */
function normalizeLowS(s: Buffer): Buffer {
  let sv = BigInt("0x" + s.toString("hex"));
  if (sv > P256_N / 2n) sv = P256_N - sv;
  return Buffer.from(sv.toString(16).padStart(64, "0"), "hex");
}

/**
 * Parse an armored `ssh-keygen -Y sign` blob (`-----BEGIN SSH SIGNATURE-----`)
 * into the pubkey + signature the matching verifier's capsule carries. Handles
 * both ecdsa-sha2-nistp256 and ssh-ed25519; throws on anything else.
 */
export function parseSshSig(armored: string): ParsedSshSig {
  const b64 = armored
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("-----"))
    .join("");
  if (!b64) throw new Error("Not an SSH signature (expected -----BEGIN SSH SIGNATURE-----)");
  const raw = Buffer.from(b64, "base64");

  const r = sshReader(raw);
  if (r.bytes(6).toString("latin1") !== "SSHSIG") throw new Error("Not an SSHSIG blob");
  const version = r.u32();
  if (version !== 1) throw new Error(`Unsupported SSHSIG version ${version}`);
  const pubkeyWire = Buffer.from(r.str());
  const namespace = r.str().toString();
  r.str(); // reserved
  const hashAlg = r.str().toString();
  const sig = r.str();

  const pr = sshReader(pubkeyWire);
  const keyType = pr.str().toString();
  const base = { namespace, hashAlg, pubkeyWire };

  if (keyType === "ecdsa-sha2-nistp256") {
    pr.str(); // curve name "nistp256"
    const q = pr.str(); // 0x04 ‖ x ‖ y
    if (q.length !== 65 || q[0] !== 0x04) throw new Error("Unexpected EC point encoding");
    const sr = sshReader(sig);
    if (sr.str().toString() !== keyType) throw new Error("Signature/key type mismatch");
    const sblob = sshReader(sr.str());
    return {
      ...base,
      keyType,
      x: Buffer.from(q.subarray(1, 33)),
      y: Buffer.from(q.subarray(33, 65)),
      r: mpintTo32(sblob.str()),
      s: normalizeLowS(mpintTo32(sblob.str())),
    };
  }

  if (keyType === "ssh-ed25519") {
    const pubkey = Buffer.from(pr.str()); // 32-byte compressed A
    if (pubkey.length !== 32) throw new Error("Unexpected ed25519 pubkey length");
    const sr = sshReader(sig);
    if (sr.str().toString() !== keyType) throw new Error("Signature/key type mismatch");
    const raw64 = sr.str(); // R(32) ‖ S(32)
    if (raw64.length !== 64) throw new Error("Unexpected ed25519 signature length");
    return {
      ...base,
      keyType,
      pubkey,
      sigR: Buffer.from(raw64.subarray(0, 32)),
      sigS: Buffer.from(raw64.subarray(32, 64)),
    };
  }

  if (keyType === "ssh-rsa") {
    const e = stripLeadingZeros(pr.str()); // mpint(e) — must be 65537
    const n = stripLeadingZeros(pr.str()); // mpint(n) — big-endian modulus
    if (BigInt("0x" + e.toString("hex")) !== 65537n) {
      throw new Error("Unsupported RSA exponent (only 65537 is supported)");
    }
    const sr = sshReader(sig);
    if (sr.str().toString() !== "rsa-sha2-512") {
      throw new Error("Unsupported RSA signature algorithm (need rsa-sha2-512)");
    }
    const rawSig = sr.str(); // k-byte RSA signature (fixed length, not mpint)
    return { ...base, keyType, n, sig: Buffer.from(rawSig), modBits: n.length * 8 };
  }

  throw new Error(
    `Unsupported SSH key type "${keyType}" (need ecdsa-sha2-nistp256, ssh-ed25519 or ssh-rsa)`,
  );
}

/** Pack the SshVerifier (P-256) capsule blob from a parsed ecdsa SSHSIG:
 * pubkey_x(32) ‖ pubkey_y(32) ‖ signature r‖s(64), one byte per field. */
export function buildSshBlob(parsed: ParsedEcdsaSig): Fr[] {
  return [...parsed.x, ...parsed.y, ...parsed.r, ...parsed.s].map((b) => new Fr(BigInt(b)));
}

/** Split a field-element bigint into three little-endian 120-bit limbs — the
 * ED25519_Fq bignum representation the circuit reconstructs via `from_limbs`. */
function limbs120(x: bigint): Fr[] {
  const mask = (1n << 120n) - 1n;
  return [new Fr(x & mask), new Fr((x >> 120n) & mask), new Fr(x >> 240n)];
}

/** Decompress a 32-byte compressed Ed25519 point to affine (x, y) bigints.
 * The point class is `ExtendedPoint` in current @noble/curves, `Point` in newer
 * releases — accept either. */
function decompressEd25519(compressed: Buffer): { x: bigint; y: bigint } {
  const PointClass = (ed25519 as { Point?: typeof ed25519.ExtendedPoint }).Point ?? ed25519.ExtendedPoint;
  return PointClass.fromHex(compressed.toString("hex")).toAffine();
}

/** Pack the SshEd25519Verifier capsule from a parsed ed25519 SSHSIG:
 * A.x(3) ‖ A.y(3) ‖ R.x(3) ‖ R.y(3) ‖ S(1) — 13 fields. The pubkey A and
 * signature point R are decompressed here (hints); the circuit re-checks them
 * on-curve and against the signature. */
export function buildEd25519Capsule(parsed: ParsedEd25519Sig): Fr[] {
  const a = decompressEd25519(parsed.pubkey);
  const r = decompressEd25519(parsed.sigR);
  const s = BigInt("0x" + Buffer.from(parsed.sigS).reverse().toString("hex")); // LE -> bigint
  return [...limbs120(a.x), ...limbs120(a.y), ...limbs120(r.x), ...limbs120(r.y), new Fr(s)];
}

/** Split a bigint into `count` little-endian 120-bit limbs (noir-bignum layout). */
function limbsN(x: bigint, count: number): Fr[] {
  const mask = (1n << 120n) - 1n;
  return Array.from({ length: count }, (_, i) => new Fr((x >> (120n * BigInt(i))) & mask));
}

/** RSA key sizes the deployed SshRsaVerifier contracts support (one per size). */
export const RSA_SUPPORTED_BITS = [3072];

/** Pack the SshRsaVerifier capsule from a parsed ssh-rsa SSHSIG:
 * modulus(N) ‖ redc_param(N) ‖ signature(N) — 3·N 120-bit limbs, N = modBits/120.
 * `redc_param = floor(2^(2·modBits + 6) / n)` is noir-bignum's Barrett hint (only
 * an optimisation — the circuit constrains the reduction, so it can't forge). */
export function buildRsaCapsule(parsed: ParsedRsaSig): Fr[] {
  const modBits = parsed.modBits;
  if (!RSA_SUPPORTED_BITS.includes(modBits)) {
    throw new Error(`Unsupported RSA key size ${modBits}-bit (supported: ${RSA_SUPPORTED_BITS.join(", ")})`);
  }
  const numLimbs = Math.ceil(modBits / 120);
  const n = BigInt("0x" + parsed.n.toString("hex"));
  const sig = BigInt("0x" + parsed.sig.toString("hex"));
  const redc = (1n << BigInt(2 * modBits + 6)) / n; // BARRETT_REDUCTION_OVERFLOW_BITS = 6
  return [...limbsN(n, numLimbs), ...limbsN(redc, numLimbs), ...limbsN(sig, numLimbs)];
}
