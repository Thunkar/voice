use aztec::macros::aztec;

/// MockVerifier — the dev/testing member of Voice's pluggable verifier family.
///
/// Every verifier implements the same private interface:
///
///     verify(user, claim_type, claim_value, secret) -> [claim_type, claim_value, unique_id]
///
/// This one "verifies" knowledge of a secret: `unique_id = poseidon2([secret,
/// claim_type])`. Same secret ⇒ same unique_id per claim type, so Voice's
/// nullifier makes each (secret, claim_type) one-shot across all accounts and
/// pseudonyms — while one secret can still claim *different* types. That's
/// exactly the shape of zkpassport's (domain, scope)-separated identifiers.
///
/// The real verifiers (zkpassport age/country, StealthNote org JWT) replace the
/// body with `std::verify_proof_with_type(vk, proof, public_inputs, vk_hash,
/// HONK)` plus semantic checks on the public inputs (scope binding, freshness,
/// binding to `user`), and derive `unique_id` from the proof's scoped
/// identifier instead of a secret.
#[aztec]
pub contract MockVerifier {
    use aztec::macros::functions::external;
    use aztec::protocol::{address::AztecAddress, hash::poseidon2_hash};

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        secret: Field,
    ) -> [Field; 3] {
        // Stand-in for real proof verification.
        assert(secret != 0, "Invalid proof");
        assert(claim_value != 0, "Empty claim value");
        // `user` is authenticated upstream by Voice (note ownership); a real
        // verifier additionally asserts the proof is bound to this user so
        // proofs can't be lifted and replayed by someone else.
        let _ = user;
        let unique_id = poseidon2_hash([secret, claim_type]);
        [claim_type, claim_value, unique_id]
    }
}
