use aztec::macros::aztec;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble // '0'..'9'
    } else {
        87 + nibble // 'a'..'f'
    }
}

/// SshVerifier — proof of control of a GitHub-listed SSH key, verifying a real
/// `ssh-keygen -Y sign` SSHSIG signature in-circuit. Fully self-sovereign: no
/// third party, no inner circuit — the same self-sovereign shape as the other
/// signature verifiers, just P-256 + SHA-256/SHA-512 instead of secp256k1 + keccak.
///
/// Currently handles the `ecdsa-sha2-nistp256` (NIST P-256) key type; the
/// ed25519 curve is a planned second branch in this same contract (one "github"
/// badge, claim type 15), gated on a Noir ed25519 lib.
///
/// The user signs the fixed-shape message
///
///     "Voice binds 0x<64 hex chars of the aztec account address>"
///
/// with `ssh-keygen -Y sign -n voice`, which produces an armored SSHSIG. The
/// browser parses that blob into (pubkey x‖y, signature r‖s) and passes them in
/// a user-scoped capsule (hints — soundness is the in-circuit checks). The
/// circuit reconstructs exactly what `ssh-keygen` signed and verifies it:
///   1. rebuild "Voice binds 0x<account>" from `user` and take H = sha512(msg),
///   2. rebuild the SSHSIG signed blob
///        "SSHSIG" ‖ str("voice") ‖ str("") ‖ str("sha512") ‖ str(H)
///      and take digest = sha256(blob) — what ECDSA actually signs,
///   3. verify the P-256 signature over `digest` against the hinted pubkey,
///   4. recompute the SSH key fingerprint = SHA-256(ssh-wire pubkey).
///
/// `unique_id = fingerprint` makes each SSH key one claim across all pseudonyms.
/// `claim_value` is the **GitHub username** (packed, right-aligned, ≤31 bytes) —
/// passed through, NOT proven in-circuit. The username↔key linkage is public and
/// auditable: anyone fetches `api.github.com/users/<username>/keys`, computes each
/// key's `ssh-keygen -lf` fingerprint, and checks the on-chain nullifier
/// `poseidon2([15, fingerprint])`. A false username is therefore detectable (the
/// proven key won't appear under it) and a key you don't control is unusable (the
/// signature won't verify), so the badge is trustworthy without an in-circuit
/// proof of the GitHub API response.
#[aztec]
pub contract SshVerifier {
    use aztec::macros::functions::external;
    use aztec::oracle::capsules;
    use aztec::protocol::{address::AztecAddress, traits::ToField};
    use sha256::sha256_var;
    use std::ecdsa_secp256r1::verify_signature;

    /// Capsule (scoped to the user): pubkey_x(32) ‖ pubkey_y(32) ‖ sig r‖s(64),
    /// one byte per field.
    global CAPSULE_SLOT: Field = 1;
    global CAPSULE_LEN: u32 = 128;

    // "Voice binds 0x" (14) + 64 hex chars = 78-byte signed message.
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 78;

    // SSHSIG signed blob (PROTOCOL.sshsig): the bytes ECDSA actually signs are
    //   "SSHSIG" ‖ str(namespace) ‖ str(reserved) ‖ str(hash_alg) ‖ str(H)
    // where str(s) = uint32-BE-length ‖ bytes, H = sha512(message), namespace =
    // "voice", reserved = "", hash_alg = "sha512". Fixed layout, 97 bytes:
    //   [0..6)  "SSHSIG"        [6..10)  len=5   [10..15) "voice"
    //   [15..19) len=0 (reserved)         [19..23) len=6  [23..29) "sha512"
    //   [29..33) len=64                   [33..97) H
    global MAGIC: [u8; 6] = [0x53, 0x53, 0x48, 0x53, 0x49, 0x47]; // "SSHSIG"
    global NAMESPACE: [u8; 5] = [0x76, 0x6f, 0x69, 0x63, 0x65]; // "voice"
    global HASH_ALG: [u8; 6] = [0x73, 0x68, 0x61, 0x35, 0x31, 0x32]; // "sha512"
    global SSHSIG_LEN: u32 = 97;

    // SSH wire encoding of an ecdsa-sha2-nistp256 public key:
    //   string("ecdsa-sha2-nistp256") ‖ string("nistp256") ‖ string(0x04‖x‖y)
    // Total 104 bytes; its SHA-256 is exactly the fingerprint `ssh-keygen -lf`
    // prints (SHA256:base64).
    global KEY_TYPE: [u8; 19] = [
        0x65, 0x63, 0x64, 0x73, 0x61, 0x2d, 0x73, 0x68, 0x61, 0x32, 0x2d, 0x6e, 0x69, 0x73,
        0x74, 0x70, 0x32, 0x35, 0x36,
    ];
    global CURVE: [u8; 8] = [0x6e, 0x69, 0x73, 0x74, 0x70, 0x32, 0x35, 0x36];
    global WIRE_LEN: u32 = 104;

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        _secret: Field,
    ) -> [Field; 3] {
        // Safety: pure hints — a wrong pubkey or signature fails the checks below.
        let maybe_blob = unsafe {
            capsules::load::<[Field; CAPSULE_LEN]>(self.address, CAPSULE_SLOT, user)
        };
        assert(maybe_blob.is_some(), "Missing ssh signature capsule");
        let blob = maybe_blob.unwrap();

        let mut pubkey_x: [u8; 32] = [0; 32];
        let mut pubkey_y: [u8; 32] = [0; 32];
        let mut signature: [u8; 64] = [0; 64];
        for i in 0..32 {
            pubkey_x[i] = blob[i] as u8;
            pubkey_y[i] = blob[32 + i] as u8;
        }
        for i in 0..64 {
            signature[i] = blob[64 + i] as u8;
        }

        // (1) Rebuild "Voice binds 0x<account hex>" and SHA-512 it — H is what the
        // SSHSIG blob carries, and the account binding makes signatures
        // non-replayable across accounts.
        let account_bytes: [u8; 32] = user.to_field().to_be_bytes();
        let mut message: [u8; MSG_LEN] = [0; MSG_LEN];
        for i in 0..14 {
            message[i] = PAYLOAD_PREFIX[i];
        }
        for i in 0..32 {
            message[14 + 2 * i] = crate::hex_char(account_bytes[i] >> 4);
            message[14 + 2 * i + 1] = crate::hex_char(account_bytes[i] & 15);
        }
        let h = sha512::sha512::digest(message);

        // (2) Rebuild the exact SSHSIG signed blob and (3) verify the ECDSA
        // signature over sha256(blob) — what `ssh-keygen -Y sign` computed.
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
        let digest = sha256_var(sig_blob, SSHSIG_LEN);
        assert(
            verify_signature(pubkey_x, pubkey_y, signature, digest),
            "Invalid signature",
        );

        // (4) Recompute the SSH key fingerprint = SHA-256(ssh-wire public key).
        let mut wire: [u8; WIRE_LEN] = [0; WIRE_LEN];
        wire[3] = 19; // string("ecdsa-sha2-nistp256")
        for i in 0..19 {
            wire[4 + i] = KEY_TYPE[i];
        }
        wire[26] = 8; // string("nistp256")
        for i in 0..8 {
            wire[27 + i] = CURVE[i];
        }
        wire[38] = 65; // string(0x04 ‖ x ‖ y)
        wire[39] = 0x04;
        for i in 0..32 {
            wire[40 + i] = pubkey_x[i];
            wire[72 + i] = pubkey_y[i];
        }
        let fingerprint = sha256_var(wire, WIRE_LEN);

        // Top 31 bytes of the fingerprint pack into a Field: the per-key nullifier
        // (one claim per SSH key, ever, across all pseudonyms). `claim_value` (the
        // GitHub username) rides through unconstrained — auditable, not proven.
        let mut fp: Field = 0;
        for i in 0..31 {
            fp = fp * 256 + (fingerprint[i] as Field);
        }

        [claim_type, claim_value, fp]
    }
}
