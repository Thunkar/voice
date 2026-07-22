use aztec::macros::aztec;

/// IVerifier — the pluggable-verifier interface, as a contract.
///
/// This crate exists only for the Noir interface the aztec macros generate
/// from it (the same trick as the protocol's `fee_juice_interface`): Voice
/// depends on it and dispatches claims with
///
/// ```noir
/// let result = self.call(IVerifier::at(config.verifier).verify(user, claim_type, claim_value, secret));
/// ```
///
/// instead of hand-rolling a `FunctionSelector::from_signature` +
/// `call_private_function` pair. The selector is derived from the signature
/// below — `verify((Field),Field,Field,Field)` — so every deployed verifier
/// whose `verify` matches it is callable through this interface. The body is
/// deliberately a stub: the contract is never deployed.
///
/// Contract for implementers:
///   - runs in the caller's SETUP phase (before Voice pays fees) — verify
///     everything, change nothing;
///   - proof material arrives via capsules scoped to `user`;
///   - returns `[claim_type, verified_claim_value, unique_id]`, where
///     `unique_id` is stable per real-world identity (Voice nullifies
///     `poseidon2([claim_type, unique_id])` — one claim per human per type).
#[aztec]
pub contract IVerifier {
    use aztec::{macros::functions::external, protocol::address::AztecAddress};

    // NOTE: the body must stay a plain stub (no assert(false)) — a statically
    // unsatisfiable circuit crashes bb's verification-key generation.
    //
    // No compile-time conformance links this to the real verifiers (cross-
    // contract dispatch is by address+selector), so any change to this
    // signature must be mirrored in every implementer — mock_verifier,
    // org_verifier, eth_state_verifier, the ssh_* verifiers, zkpassport_verifier —
    // or claims revert at runtime, not build time.
    #[external("private")]
    fn verify(user: AztecAddress, claim_type: Field, claim_value: Field, secret: Field) -> [Field; 3] {
        let _ = (user, claim_type, claim_value, secret);
        [0, 0, 0]
    }
}
