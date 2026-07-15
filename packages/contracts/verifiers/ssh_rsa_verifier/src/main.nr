use aztec::macros::aztec;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble // '0'..'9'
    } else {
        87 + nibble // 'a'..'f'
    }
}

/// SshRsaVerifier — the RSA twin of SshVerifier/SshEd25519Verifier. Proves control
/// of a GitHub-listed `ssh-rsa` key from a real `ssh-keygen -Y sign -n voice`
/// SSHSIG, using zkpassport's `noir_rsa` (RSA PKCS#1 v1.5, in-circuit). Separate
/// contract + claim type (18) like the other curves (ACIR compiles all branches).
///
/// **Key size is fixed to 3072-bit** (the generic `ModBits`/`NumLimbs` are a
/// compile-time size). GitHub allows 2048/3072/4096 RSA keys; other sizes need a
/// sibling contract with the matching `BigNumParams<N, ModBits>` — the app routes
/// by the parsed modulus bit-length. Public exponent is hard-coded 65537 (what
/// ssh-keygen always uses); a key with a different `e` won't match.
///
/// `ssh-keygen -Y sign` with an RSA key produces an **rsa-sha2-512** signature:
/// RSA PKCS#1 v1.5 over `sha512(blob)`, where `blob` is the same 97-byte SSHSIG
/// structure as the other curves and its embedded `H = sha512(message)`. The
/// circuit:
///   1. H  = sha512("Voice binds 0x<account>"),
///   2. blob = "SSHSIG" ‖ str("voice") ‖ str("") ‖ str("sha512") ‖ str(H),
///      digest = sha512(blob),
///   3. `verify_sha512_pkcs1v15(digest, sig, 65537)` (s^65537 mod n + PKCS#1),
///   4. fingerprint = SHA-256(ssh-rsa wire = str("ssh-rsa") ‖ mpint(65537) ‖
///      mpint(n)).
///
/// `unique_id = fingerprint` (one key = one claim); `claim_value` is the GitHub
/// username (auditable, not proven — see SshVerifier). The modulus n, its Barrett
/// `redc_param`, and the signature s arrive as 120-bit bignum limbs in the capsule
/// (hints); the signature check binds n, and redc is only an unconstrained
/// reduction hint (the in-circuit `a*b = q*n + r` constraint enforces correctness).
#[aztec]
pub contract SshRsaVerifier {
    use aztec::macros::functions::external;
    use aztec::oracle::capsules;
    use aztec::protocol::{address::AztecAddress, traits::ToField};
    use sha256::sha256_var;
    use sha512::sha512::sha512_var;
    use noir_rsa::rsa::verify_sha512_pkcs1v15;
    use bignum::{params::BigNumParams, RuntimeBigNum};

    global MODBITS: u32 = 3072;
    global LIMBS: u32 = 26; // ceil(3072 / 120)
    global N_BYTES: u32 = 384; // (3072 + 7) / 8

    /// Capsule (scoped to the user): modulus(26) ‖ redc_param(26) ‖ signature(26)
    /// — each a 120-bit little-endian bignum limb, one per Field.
    global CAPSULE_SLOT: Field = 1;
    global CAPSULE_LEN: u32 = 78; // 3 * LIMBS

    // "Voice binds 0x" (14) + 64 hex chars = 78-byte signed message.
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 78;

    // SSHSIG signed blob (identical shape to the other curves): 97 bytes.
    global MAGIC: [u8; 6] = [0x53, 0x53, 0x48, 0x53, 0x49, 0x47]; // "SSHSIG"
    global NAMESPACE: [u8; 5] = [0x76, 0x6f, 0x69, 0x63, 0x65]; // "voice"
    global HASH_ALG: [u8; 6] = [0x73, 0x68, 0x61, 0x35, 0x31, 0x32]; // "sha512"
    global SSHSIG_LEN: u32 = 97;

    // SSH wire encoding of an ssh-rsa public key:
    //   string("ssh-rsa") ‖ mpint(e) ‖ mpint(n)
    // e = 65537 -> mpint = str([0x01,0x00,0x01]); n is 3072-bit (top bit set) ->
    // mpint = str(0x00 ‖ n_be_bytes[384]). Total 407 bytes.
    global KEY_TYPE: [u8; 7] = [0x73, 0x73, 0x68, 0x2d, 0x72, 0x73, 0x61]; // "ssh-rsa"
    global WIRE_LEN: u32 = 407;

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        _secret: Field,
    ) -> [Field; 3] {
        // Safety: pure hints — a wrong modulus/signature fails the checks below.
        let maybe_blob = unsafe {
            capsules::load::<[Field; CAPSULE_LEN]>(self.address, CAPSULE_SLOT, user)
        };
        assert(maybe_blob.is_some(), "Missing ssh signature capsule");
        let blob = maybe_blob.unwrap();

        let mut modulus: [u128; LIMBS] = [0; LIMBS];
        let mut redc: [u128; LIMBS] = [0; LIMBS];
        let mut sig_limbs: [u128; LIMBS] = [0; LIMBS];
        for i in 0..LIMBS {
            modulus[i] = blob[i] as u128;
            redc[i] = blob[LIMBS + i] as u128;
            sig_limbs[i] = blob[2 * LIMBS + i] as u128;
        }
        let params: BigNumParams<LIMBS, MODBITS> = BigNumParams::new(false, modulus, redc);
        let sig: RuntimeBigNum<LIMBS, MODBITS> = RuntimeBigNum { params, limbs: sig_limbs };

        // (1) Rebuild "Voice binds 0x<account hex>" and SHA-512 it (the account
        // binding makes signatures non-replayable across accounts).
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
        let h = sha512_var(msg_bv);

        // (2) Rebuild the SSHSIG signed blob and (3) RSA-verify sha512(blob).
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
        let digest = sha512_var(blob_bv);
        assert(verify_sha512_pkcs1v15(digest, sig, 65537), "Invalid signature");

        // (4) fingerprint = SHA-256(ssh-rsa wire pubkey). n is recomputed from the
        // proven modulus, so the fingerprint is the real key's.
        let n_bn: RuntimeBigNum<LIMBS, MODBITS> = RuntimeBigNum { params, limbs: modulus };
        let n_le: [u8; N_BYTES] = n_bn.to_le_bytes();
        let mut wire: [u8; WIRE_LEN] = [0; WIRE_LEN];
        wire[3] = 7; // string("ssh-rsa")
        for i in 0..7 {
            wire[4 + i] = KEY_TYPE[i];
        }
        wire[14] = 3; // mpint(e) length
        wire[15] = 0x01;
        wire[16] = 0x00;
        wire[17] = 0x01;
        wire[20] = 0x01; // mpint(n) length = 385 = 0x0181
        wire[21] = 0x81;
        wire[22] = 0x00; // mpint sign byte (n's top bit is set)
        for i in 0..N_BYTES {
            wire[23 + i] = n_le[N_BYTES - 1 - i]; // little-endian -> big-endian
        }
        let fingerprint = sha256_var(wire, WIRE_LEN);

        let mut fp: Field = 0;
        for i in 0..31 {
            fp = fp * 256 + (fingerprint[i] as Field);
        }

        [claim_type, claim_value, fp]
    }
}
