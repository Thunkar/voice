//! Param-commitment recomputation, mirrored byte-exactly from zkpassport's
//! circuit libs (`src/noir/lib/{compare/age,bind,disclose}` in
//! zkpassport/circuits) so the values we recompute here equal the ones
//! committed in the outer proof's public inputs. We deliberately use the SAME
//! poseidon crate (noir-lang/poseidon v0.3.0) and the SAME packing as those
//! libs, so `Poseidon2::hash` matches bit-for-bit.
//!
//! An outer_count_5 proof carries two param commitments (one per disclosure
//! subproof). Voice's query is a constraint (age>=18 OR disclose-nationality)
//! plus a bind to the claiming Aztec account, so the two commitments are
//! {constraint, bind} in a query-dependent order — hence membership checks,
//! not positional ones, in the verifier.

use poseidon::poseidon2::Poseidon2;

// zkpassport ProofType constants (utils::constants).
global PROOF_TYPE_DISCLOSE: Field = 0;
global PROOF_TYPE_AGE: Field = 1;
global PROOF_TYPE_BIND: Field = 8;

// utils::constants::MAX_MRZ_LENGTH (= ID_CARD_MRZ_LENGTH). Passport (TD3)
// nationality is a 3-byte alpha-3 code at PASSPORT_NATIONALITY_INDEX.
pub global MAX_MRZ_LENGTH: u32 = 90;
pub global PASSPORT_NATIONALITY_INDEX: u32 = 54;
pub global NATIONALITY_LENGTH: u32 = 3;

// The bind circuit hashes a fixed 509-byte data buffer. For a bound
// user_address, BoundData = [identifier=1, len_hi, len_lo, ...address_bytes],
// zero-padded to 509 (see @zkpassport/utils formatBoundData + BoundDataIdentifier).
global BIND_DATA_LEN: u32 = 509;
global BIND_N: u32 = (BIND_DATA_LEN + 30) / 31; // 17
global DISCLOSE_N: u32 = (MAX_MRZ_LENGTH + 30) / 31; // 3
global USER_ADDRESS_IDENTIFIER: u8 = 1; // BoundDataIdentifier.USER_ADDRESS

// ── packing helpers (verbatim from utils::lib, bool→u8 since mask entries are 0/1) ──

fn pack_be_bit_into_field<let NBits: u32>(x: [u8; NBits]) -> Field {
    let mut result: Field = 0;
    for i in 0..NBits {
        result *= 2;
        result += x[i] as Field;
    }
    result
}

fn pack_be_bytes_into_fields<let NBytes: u32, let N: u32, let MAX_FIELD_SIZE_IN_BYTES: u32>(
    x: [u8; NBytes],
) -> [Field; N] {
    let mut result = [0 as Field; N];
    let mut k = 0;
    // The first (most-significant) field takes the remainder bytes; result[N-1]
    // holds the leading bytes, result[0] the trailing ones (big-endian, reversed
    // field order) — exactly as the zkpassport util does it.
    let mut first: Field = 0;
    for _j in 0..(MAX_FIELD_SIZE_IN_BYTES - (N * MAX_FIELD_SIZE_IN_BYTES - NBytes)) {
        first *= 256;
        first += x[k] as Field;
        k += 1;
    }
    result[N - 1] = first;
    for i in 1..N {
        let mut limb: Field = 0;
        for _j in 0..MAX_FIELD_SIZE_IN_BYTES {
            limb *= 256;
            limb += x[k] as Field;
            k += 1;
        }
        result[N - i - 1] = limb;
    }
    result
}

// ── param commitments (mirror calculate_param_commitment in each lib) ────────

/// age: `Poseidon2([PROOF_TYPE_AGE, 2, min_age, max_age], 4)`.
pub fn age_commitment(min_age: u8, max_age: u8) -> Field {
    let params = [PROOF_TYPE_AGE, 2, min_age as Field, max_age as Field];
    Poseidon2::hash(params, 4)
}

/// bind(user_address): `Poseidon2([PROOF_TYPE_BIND, 17, ...pack31(data509)], 19)`.
/// `account` is the claiming Aztec address as a Field; binding it here is what
/// makes a proof non-replayable under another account.
pub fn bind_commitment(account: Field) -> Field {
    let addr_bytes: [u8; 32] = account.to_be_bytes();
    let mut data: [u8; BIND_DATA_LEN] = [0; BIND_DATA_LEN];
    data[0] = USER_ADDRESS_IDENTIFIER;
    data[1] = 0; // (32 as u16) >> 8
    data[2] = 32; // (32 as u16) & 0xff
    for i in 0..32 {
        data[3 + i] = addr_bytes[i];
    }
    let packed: [Field; BIND_N] = pack_be_bytes_into_fields::<BIND_DATA_LEN, BIND_N, 31>(data);
    let mut params = [0 as Field; 2 + BIND_N];
    params[0] = PROOF_TYPE_BIND;
    params[1] = BIND_N as Field;
    for i in 0..BIND_N {
        params[2 + i] = packed[i];
    }
    Poseidon2::hash(params, 2 + BIND_N)
}

/// disclose: `Poseidon2([PROOF_TYPE_DISCLOSE, len-2, pack_bits(mask), ...pack31(bytes)], 3+N)`.
pub fn disclose_commitment(
    mask: [u8; MAX_MRZ_LENGTH],
    disclosed_bytes: [u8; MAX_MRZ_LENGTH],
) -> Field {
    let packed: [Field; DISCLOSE_N] =
        pack_be_bytes_into_fields::<MAX_MRZ_LENGTH, DISCLOSE_N, 31>(disclosed_bytes);
    let mut params = [0 as Field; 3 + DISCLOSE_N];
    params[0] = PROOF_TYPE_DISCLOSE;
    params[1] = (3 + DISCLOSE_N - 2) as Field;
    params[2] = pack_be_bit_into_field::<MAX_MRZ_LENGTH>(mask);
    for i in 0..DISCLOSE_N {
        params[3 + i] = packed[i];
    }
    Poseidon2::hash(params, 3 + DISCLOSE_N)
}
