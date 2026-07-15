use aztec::macros::aztec;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble // '0'..'9'
    } else {
        87 + nibble // 'a'..'f'
    }
}

/// SshEd25519Verifier — the ed25519 twin of `SshVerifier`. Proves control of a
/// GitHub-listed `ssh-ed25519` key (the common GitHub key type) from a real
/// `ssh-keygen -Y sign -n voice` SSHSIG. Separate contract + claim type (16)
/// from the P-256 one on purpose: Ed25519 verification is a large bignum circuit,
/// so folding both curves into one `verify` would compile the ed25519 gates into
/// every P-256 claim too (ACIR has no branch pruning). The app routes by the
/// pasted key type; both surface as the same "github.com/<username>" badge.
///
/// The user signs "Voice binds 0x<64 hex of the aztec account>". The circuit
/// rebuilds exactly what ssh-keygen signed and Ed25519-verifies it:
///   1. H = sha512("Voice binds 0x<account>"),
///   2. blob = "SSHSIG" ‖ str("voice") ‖ str("") ‖ str("sha512") ‖ str(H) —
///      Ed25519 signs this blob directly (its own sha512(R‖A‖blob) inside),
///   3. `ed25519_verify(A, S, R, blob)` (RFC 8032, cofactored),
///   4. fingerprint = SHA-256(ssh-ed25519 wire pubkey = str("ssh-ed25519") ‖
///      str(compress(A))).
///
/// `unique_id = fingerprint` (one key = one claim across all pseudonyms);
/// `claim_value` is the GitHub username (auditable, not proven — see SshVerifier).
///
/// The pubkey A and signature point R arrive DECOMPRESSED as (x, y) bignum limbs
/// in the capsule (hints — the browser decompresses; soundness is
/// `assert_is_on_curve` inside `ed25519_verify` plus the signature check, and
/// `compress(A)` is recomputed for both the hash and the fingerprint).
#[aztec]
pub contract SshEd25519Verifier {
    use aztec::macros::functions::external;
    use aztec::oracle::capsules;
    use aztec::protocol::{address::AztecAddress, traits::ToField};
    use sha256::sha256_var;
    use sha512::sha512;
    use ed25519::{compress, ed25519_verify};
    use edwards_bignum::ed25519::Ed25519;
    use edwards_bignum::ScalarField;
    use bignum::{bignum::BigNum, ED25519_Fq as Fq};

    /// Capsule (scoped to the user): A.x(3) ‖ A.y(3) ‖ R.x(3) ‖ R.y(3) ‖ S(1) —
    /// each point coord as three 120-bit little-endian bignum limbs (one per
    /// Field), S as a single scalar Field.
    global CAPSULE_SLOT: Field = 1;
    global CAPSULE_LEN: u32 = 13;

    // "Voice binds 0x" (14) + 64 hex chars = 78-byte signed message.
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 78;

    // SSHSIG signed blob (identical shape to the P-256 verifier): 97 bytes,
    //   [0..6) "SSHSIG"  [6..10) len=5  [10..15) "voice"  [15..19) len=0
    //   [19..23) len=6   [23..29) "sha512"  [29..33) len=64  [33..97) H
    global MAGIC: [u8; 6] = [0x53, 0x53, 0x48, 0x53, 0x49, 0x47]; // "SSHSIG"
    global NAMESPACE: [u8; 5] = [0x76, 0x6f, 0x69, 0x63, 0x65]; // "voice"
    global HASH_ALG: [u8; 6] = [0x73, 0x68, 0x61, 0x35, 0x31, 0x32]; // "sha512"
    global SSHSIG_LEN: u32 = 97;

    // SSH wire encoding of an ssh-ed25519 public key:
    //   string("ssh-ed25519") ‖ string(A) where A is the 32-byte compressed point.
    // Total 51 bytes; its SHA-256 is the `ssh-keygen -lf` fingerprint.
    global KEY_TYPE: [u8; 11] =
        [0x73, 0x73, 0x68, 0x2d, 0x65, 0x64, 0x32, 0x35, 0x35, 0x31, 0x39]; // "ssh-ed25519"
    global WIRE_LEN: u32 = 51;

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        _secret: Field,
    ) -> [Field; 3] {
        // Safety: pure hints — a wrong point or signature fails the checks below.
        let maybe_blob = unsafe {
            capsules::load::<[Field; CAPSULE_LEN]>(self.address, CAPSULE_SLOT, user)
        };
        assert(maybe_blob.is_some(), "Missing ssh signature capsule");
        let blob = maybe_blob.unwrap();

        // Reconstruct A (pubkey) and R (sig point) from decompressed (x,y) limbs,
        // and S from a single Field. `ed25519_verify` asserts both are on-curve.
        let pubkey = Ed25519::from((
            Fq::from_limbs([blob[0] as u128, blob[1] as u128, blob[2] as u128]),
            Fq::from_limbs([blob[3] as u128, blob[4] as u128, blob[5] as u128]),
        ));
        let sig_point = Ed25519::from((
            Fq::from_limbs([blob[6] as u128, blob[7] as u128, blob[8] as u128]),
            Fq::from_limbs([blob[9] as u128, blob[10] as u128, blob[11] as u128]),
        ));
        let sig_scalar = ScalarField::<64>::from(blob[12]);

        // (1) Rebuild "Voice binds 0x<account hex>" and SHA-512 it — the account
        // binding makes signatures non-replayable across accounts.
        let account_bytes: [u8; 32] = user.to_field().to_be_bytes();
        let mut message: [u8; MSG_LEN] = [0; MSG_LEN];
        for i in 0..14 {
            message[i] = PAYLOAD_PREFIX[i];
        }
        for i in 0..32 {
            message[14 + 2 * i] = crate::hex_char(account_bytes[i] >> 4);
            message[14 + 2 * i + 1] = crate::hex_char(account_bytes[i] & 15);
        }
        let msg_bv: BoundedVec<u8, MSG_LEN> = BoundedVec::from_array(message);
        let h = sha512::sha512_var(msg_bv);

        // (2) Rebuild the exact SSHSIG signed blob and (3) Ed25519-verify it.
        let mut sig_blob: [u8; SSHSIG_LEN] = [0; SSHSIG_LEN];
        for i in 0..6 {
            sig_blob[i] = MAGIC[i];
        }
        sig_blob[9] = 5; // str(namespace) length
        for i in 0..5 {
            sig_blob[10 + i] = NAMESPACE[i];
        }
        // str(reserved) length = 0 at [15..19] — already zero.
        sig_blob[22] = 6; // str(hash_alg) length
        for i in 0..6 {
            sig_blob[23 + i] = HASH_ALG[i];
        }
        sig_blob[32] = 64; // str(H) length
        for i in 0..64 {
            sig_blob[33 + i] = h[i];
        }
        let blob_bv: BoundedVec<u8, SSHSIG_LEN> = BoundedVec::from_array(sig_blob);
        assert(
            ed25519_verify(pubkey, sig_scalar, sig_point, blob_bv),
            "Invalid signature",
        );

        // (4) fingerprint = SHA-256(ssh-ed25519 wire pubkey). compress(A) is
        // recomputed from the proven point, so it's the real 32-byte pubkey.
        let a_compressed = compress(pubkey);
        let mut wire: [u8; WIRE_LEN] = [0; WIRE_LEN];
        wire[3] = 11; // string("ssh-ed25519")
        for i in 0..11 {
            wire[4 + i] = KEY_TYPE[i];
        }
        wire[18] = 32; // string(A)
        for i in 0..32 {
            wire[19 + i] = a_compressed[i];
        }
        let fingerprint = sha256_var(wire, WIRE_LEN);

        let mut fp: Field = 0;
        for i in 0..31 {
            fp = fp * 256 + (fingerprint[i] as Field);
        }

        [claim_type, claim_value, fp]
    }
}
