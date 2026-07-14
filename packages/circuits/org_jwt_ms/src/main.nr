// Microsoft variant of the Voice org-membership circuit — a fork of StealthNote's JWT circuit
// (github.com/saleel/stealthnote, MIT), adapted for claims on Aztec:
//
//   1. The Google OIDC `nonce` binds the JWT to an *Aztec account* instead of
//      an ephemeral keypair: nonce == Poseidon2([account, account_salt]).
//      The salt keeps the account address out of Google's logs.
//   2. A `nullifier` output (Poseidon2 of the `sub` claim + a scope constant)
//      makes claims one-shot per Google identity: Voice nullifies
//      (claim_type, nullifier), so one Google account funds one pseudonym.
//   3. The email domain is packed into a single field (≤31 bytes, big-endian —
//      must match packages/contracts/lib/encoding.ts) and returned as the
//      claim value.
//
// Verifies RS256 (RSA-2048 + SHA-256, partial-hash offloaded) Google JWTs via
// noir-jwt. Public inputs, in order: [account, pubkey_hash, domain_packed,
// nullifier] (pub params first, then return values).

use jwt::JWT;
use poseidon::poseidon2::Poseidon2;

global MAX_PARTIAL_DATA_LENGTH: u32 = 640; // signed data length after partial SHA
global MAX_DOMAIN_LENGTH: u32 = 31; // fits one packed field
global MAX_EMAIL_LENGTH: u32 = 128;
global MAX_SUB_LENGTH: u32 = 40; // Microsoft subject identifiers are 36-char UUIDs
global NONCE_LENGTH: u32 = 77; // decimal-encoded field element
global NULLIFIER_SCOPE: Field = 0x766f6963652d6d736f7267; // "voice-msorg"

fn main(
    partial_data: BoundedVec<u8, MAX_PARTIAL_DATA_LENGTH>,
    partial_hash: [u32; 8],
    full_data_length: u32,
    base64_decode_offset: u32,
    jwt_pubkey_modulus_limbs: [u128; 18],
    jwt_pubkey_redc_params_limbs: [u128; 18],
    jwt_signature_limbs: [u128; 18],
    domain: BoundedVec<u8, MAX_DOMAIN_LENGTH>,
    account: pub Field,
    account_salt: Field,
) -> pub (Field, Field, Field) {
    // Verify the RSA signature over the JWT's signed data.
    let jwt = JWT::init_with_partial_hash(
        partial_data,
        partial_hash,
        full_data_length,
        base64_decode_offset,
        jwt_pubkey_modulus_limbs,
        jwt_pubkey_redc_params_limbs,
        jwt_signature_limbs,
    );
    jwt.verify();

    // The nonce commits to the Aztec account: set at sign-in time by the app,
    // checked here so a JWT (and its proof) can't be replayed for another user.
    let nonce: BoundedVec<u8, NONCE_LENGTH> = jwt.get_claim_string("nonce".as_bytes());
    let nonce_field: Field = decimal_string_to_field(nonce.storage());
    let expected_nonce = Poseidon2::hash([account, account_salt], 2);
    assert(nonce_field == expected_nonce, "invalid nonce");

    // Microsoft Entra id_tokens carry no `email_verified` claim; the trust
    // anchor is the attested Microsoft JWKS keys (only real MS tokens verify)
    // and the tenant-issued email/UPN.

    // The claimed domain must appear right after the '@' in the email claim.
    let email: BoundedVec<u8, MAX_EMAIL_LENGTH> = jwt.get_claim_string("email".as_bytes());
    let domain_start_index = unsafe { get_domain_start_index_in_email(email) };
    assert(email.storage()[domain_start_index - 1] == 64, "char before domain is not '@'");
    for i in 0..MAX_DOMAIN_LENGTH {
        assert(email.storage()[domain_start_index + i] == domain.storage()[i], "invalid domain");
    }

    // Pack the domain into one big-endian field (same convention as the app's
    // string encoding: value of the first `len` bytes as a big-endian integer).
    let domain_packed = pack_bytes_to_field(domain);

    // One claim per Google identity: `sub` is Google's stable subject id.
    let sub: BoundedVec<u8, MAX_SUB_LENGTH> = jwt.get_claim_string("sub".as_bytes());
    // Hash the RAW sub bytes (Microsoft subs are UUIDs, Apple subs are
    // hex+dots — decimal-parsing them would collapse distinct identities to
    // their shared digit-subsequence and break the anti-sybil nullifier).
    let sub_hash = hash_sub(sub);
    let nullifier = Poseidon2::hash([sub_hash, NULLIFIER_SCOPE], 2);

    // Which Google key signed this: the verifier contract checks the hash
    // against its registered JWKS set.
    let mut modulus_fields: [Field; 18] = [0; 18];
    for i in 0..18 {
        modulus_fields[i] = jwt_pubkey_modulus_limbs[i] as Field;
    }
    let pubkey_hash = Poseidon2::hash(modulus_fields, 18);

    (pubkey_hash, domain_packed, nullifier)
}

/// Big-endian packing of the first `len` bytes: matches `stringToFields(s, 1)`
/// in packages/contracts/lib/encoding.ts.
fn pack_bytes_to_field(bytes: BoundedVec<u8, MAX_DOMAIN_LENGTH>) -> Field {
    let mut packed: Field = 0;
    for i in 0..MAX_DOMAIN_LENGTH {
        if i < bytes.len() {
            packed = packed * 256 + (bytes.storage()[i] as Field);
        }
    }
    packed
}

fn decimal_string_to_field<let LEN: u32>(decimal_bytes: [u8; LEN]) -> Field {
    assert(LEN <= 77);

    let mut field: Field = 0;
    let mut multiplier: Field = 1;

    for i in 0..LEN {
        let ascii_char = decimal_bytes[LEN - i - 1];
        if (ascii_char >= 48) & (ascii_char <= 57) {
            let digit = ascii_char as Field - 48;
            field += digit * multiplier;
            multiplier *= 10;
        }
    }

    field
}

unconstrained fn get_domain_start_index_in_email(email: BoundedVec<u8, MAX_EMAIL_LENGTH>) -> u32 {
    let mut domain_start_index = 0;
    for i in 0..MAX_EMAIL_LENGTH {
        if email.storage()[i] == ("@".as_bytes())[0] {
            domain_start_index = i + 1;
            break;
        }
    }

    domain_start_index
}

/// Collision-resistant hash of an OIDC `sub` of arbitrary format. Packs the
/// bytes into 31-byte big-endian chunks and hashes them with the true length
/// (so zero-padding / prefixes can't collide). Works for numeric, UUID, and
/// hex+dot subject identifiers alike.
fn hash_sub<let LEN: u32>(sub: BoundedVec<u8, LEN>) -> Field {
    let bytes = sub.storage();
    let mut chunks: [Field; 2] = [0, 0];
    for i in 0..LEN {
        let b = if i < sub.len() { bytes[i] } else { 0 };
        chunks[i / 31] = chunks[i / 31] * 256 + (b as Field);
    }
    Poseidon2::hash([chunks[0], chunks[1], sub.len() as Field], 3)
}
