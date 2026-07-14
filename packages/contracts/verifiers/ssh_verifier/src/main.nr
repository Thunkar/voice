use aztec::macros::aztec;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble // '0'..'9'
    } else {
        87 + nibble // 'a'..'f'
    }
}

/// SshVerifier — proof of control of a GitHub-listed SSH key of type
/// `ecdsa-sha2-nistp256` (NIST P-256). Fully self-sovereign: no third party,
/// no inner circuit — the same shape as EthVerifier, just P-256 + SHA-256
/// instead of secp256k1 + keccak.
///
/// The user ECDSA-signs (SHA-256) the fixed-shape message
///
///     "Voice binds 0x<64 hex chars of the aztec account address>"
///
/// with the private half of their SSH key. Public key + signature travel in a
/// capsule (hints — soundness is the in-circuit checks):
///   1. rebuild the exact message from `user` and SHA-256 it,
///   2. verify the P-256 signature against the hinted public key,
///   3. recompute the SSH key fingerprint = SHA-256(ssh-wire public key) and
///      require its top 31 bytes to equal `claim_value`.
///
/// `unique_id = fingerprint` makes each SSH key one claim across all
/// pseudonyms. The GitHub identity linkage is public and auditable, NOT proven
/// in-circuit: anyone can check `https://github.com/<user>.keys` lists a key
/// whose `ssh-keygen -lf` fingerprint matches the badge. (Proving repository
/// *contribution* would additionally need a commit-history proof — a future
/// extension; this proves control of the key that authors commits.)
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
    global BLOB_LEN: u32 = 128;

    // "Voice binds 0x" (14) + 64 hex chars = 78-byte message.
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 78;

    // SSH wire encoding of an ecdsa-sha2-nistp256 public key:
    //   string("ecdsa-sha2-nistp256") ‖ string("nistp256") ‖ string(0x04‖x‖y)
    // where string(s) = uint32-BE-length ‖ bytes. Total 104 bytes; its SHA-256
    // is exactly the fingerprint `ssh-keygen -lf` prints (SHA256:base64).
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
            capsules::load::<[Field; BLOB_LEN]>(self.address, CAPSULE_SLOT, user)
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

        // Rebuild "Voice binds 0x<account hex>" and SHA-256 it (the account
        // binding — signatures are non-replayable across accounts).
        let account_bytes: [u8; 32] = user.to_field().to_be_bytes();
        let mut message: [u8; MSG_LEN] = [0; MSG_LEN];
        for i in 0..14 {
            message[i] = PAYLOAD_PREFIX[i];
        }
        for i in 0..32 {
            message[14 + 2 * i] = crate::hex_char(account_bytes[i] >> 4);
            message[14 + 2 * i + 1] = crate::hex_char(account_bytes[i] & 15);
        }
        let message_hash = sha256_var(message, MSG_LEN);
        assert(
            verify_signature(pubkey_x, pubkey_y, signature, message_hash),
            "Invalid signature",
        );

        // Recompute the SSH key fingerprint = SHA-256(ssh-wire public key).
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

        // Top 31 bytes of the fingerprint pack into a Field: the badge and the
        // per-key nullifier (one claim per SSH key, ever, across all pseudonyms).
        let mut fp: Field = 0;
        for i in 0..31 {
            fp = fp * 256 + (fingerprint[i] as Field);
        }
        assert(fp == claim_value, "Claim value is not the proven key fingerprint");

        [claim_type, claim_value, fp]
    }
}
