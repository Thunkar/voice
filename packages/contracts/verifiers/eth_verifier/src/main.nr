use aztec::macros::aztec;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble // '0'..'9'
    } else {
        87 + nibble // 'a'..'f' (87 + 10 = 97 = 'a')
    }
}

/// EthVerifier — proof of Ethereum address ownership, fully self-sovereign:
/// no third party, no inner circuit, no external proof format.
///
/// The user signs (personal_sign / EIP-191) the fixed-shape message
///
///     "Voice binds 0x<64 hex chars of the aztec account address>"
///
/// with their Ethereum key. The signature + recovered public key travel in a
/// capsule (they're hints — soundness comes from the in-circuit checks):
///   1. rebuild the exact prefixed message from `user` and keccak it,
///   2. verify the secp256k1 signature against the hinted public key,
///   3. derive the address (last 20 bytes of keccak(pubkey)) and require it
///      to equal `claim_value`.
///
/// Binding the signed message to the Aztec account makes signatures
/// non-replayable across accounts; `unique_id = address` makes each Ethereum
/// address one-shot across all pseudonyms (Voice nullifies (type, address)).
///
/// Privacy note: attaching an address badge deliberately links the pseudonym
/// to that address's on-chain history — that's the product ("pay with data"),
/// the user chooses it.
#[aztec]
pub contract EthVerifier {
    use aztec::macros::functions::external;
    use aztec::oracle::capsules;
    use aztec::protocol::{address::AztecAddress, traits::ToField};
    use keccak256::keccak256;
    use std::ecdsa_secp256k1::verify_signature;

    /// Capsule (scoped to the user): pubkey_x(32) ‖ pubkey_y(32) ‖ sig r‖s(64),
    /// one byte per field.
    global CAPSULE_SLOT: Field = 1;
    global BLOB_LEN: u32 = 128;

    // "\x19Ethereum Signed Message:\n" (26) + "78" (2) — 78 = payload length
    global PREFIX: [u8; 28] = [
        0x19, 0x45, 0x74, 0x68, 0x65, 0x72, 0x65, 0x75, 0x6d, 0x20, 0x53, 0x69, 0x67, 0x6e,
        0x65, 0x64, 0x20, 0x4d, 0x65, 0x73, 0x73, 0x61, 0x67, 0x65, 0x3a, 0x0a, 0x37, 0x38,
    ];
    // "Voice binds 0x" (14) + 64 hex chars = 78-byte payload
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 106; // 28 + 78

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
        assert(maybe_blob.is_some(), "Missing eth signature capsule");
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

        // Rebuild the exact signed message from `user` — the account binding.
        let account_bytes: [u8; 32] = user.to_field().to_be_bytes();
        let mut message: [u8; MSG_LEN] = [0; MSG_LEN];
        for i in 0..28 {
            message[i] = PREFIX[i];
        }
        for i in 0..14 {
            message[28 + i] = PAYLOAD_PREFIX[i];
        }
        for i in 0..32 {
            message[42 + 2 * i] = crate::hex_char(account_bytes[i] >> 4);
            message[42 + 2 * i + 1] = crate::hex_char(account_bytes[i] & 15);
        }
        let message_hash = keccak256(message, MSG_LEN);

        assert(
            verify_signature(pubkey_x, pubkey_y, signature, message_hash),
            "Invalid signature",
        );

        // address = last 20 bytes of keccak(pubkey_x ‖ pubkey_y)
        let mut pubkey_bytes: [u8; 64] = [0; 64];
        for i in 0..32 {
            pubkey_bytes[i] = pubkey_x[i];
            pubkey_bytes[32 + i] = pubkey_y[i];
        }
        let pubkey_hash = keccak256(pubkey_bytes, 64);
        let mut address: Field = 0;
        for i in 12..32 {
            address = address * 256 + (pubkey_hash[i] as Field);
        }
        assert(address == claim_value, "Claim value does not match signer address");

        // One claim per Ethereum address, across all accounts and pseudonyms.
        [claim_type, claim_value, address]
    }
}
