use aztec::macros::aztec;

/// OrgVerifier — Voice's StealthNote-style workplace verifier.
///
/// Verifies an UltraHonk proof of the `org_jwt` circuit (packages/circuits):
/// "I hold a Google-issued, RSA-signed JWT for a verified email at `domain`,
/// whose OIDC nonce commits to `user`" — without revealing the email, the JWT,
/// or anything else. The proof + vk travel in a capsule (they're ~573 fields —
/// far too big for calldata, and they're private inputs anyway: nothing about
/// them ever hits the chain).
///
/// This one contract is deployed as several instances — Google workplace,
/// Microsoft 365, Apple — each pinned to its own circuit vk-hash and attesting
/// its own provider's keys. Hence the generic "signing key" naming: nothing
/// here is Google-specific.
///
/// Trust anchors:
///   - `circuit_vk_hash` (set at deploy): pins the exact circuit version. The
///     backend asserts the provided vk hashes to it.
///   - `signing_keys`: admin-attested JWKS key hashes for this instance's
///     provider (poseidon2 over the 18 RSA modulus limbs — computed by the
///     circuit). Init-once per key: rotated-out keys stay valid; good enough
///     for v1, revisit with DelayedPublicMutable if key revocation matters.
///
/// Implements Voice's uniform verifier interface:
///   verify(user, claim_type, claim_value, secret) -> [claim_type, claim_value, unique_id]
#[aztec]
pub contract OrgVerifier {
    use aztec::macros::{functions::{external, initializer, view}, storage::storage};
    use aztec::oracle::capsules;
    use aztec::protocol::{
        address::AztecAddress,
        constants::PROOF_TYPE_HONK,
        traits::ToField,
    };
    use aztec::state_vars::{Map, PublicImmutable};

    /// UltraHonk artifact sizes at aztec v5.0.0-rc.2 / bb.js
    /// `noir-recursive-no-zk` target — must match scripts/org_proof.ts output
    /// (it logs both). PROOF_TYPE_HONK expects the non-ZK 410-field shape (bb
    /// enforces this at VK-generation time).
    global VK_FIELDS: u32 = 115;
    global PROOF_FIELDS: u32 = 410;
    /// vk ‖ proof ‖ [pubkey_hash, domain_packed, nullifier]
    global BLOB_FIELDS: u32 = 528;
    /// Capsule slot the client stores the blob at (scoped to the user).
    global PROOF_CAPSULE_SLOT: Field = 1;

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
        circuit_vk_hash: PublicImmutable<Field, Context>,
        // poseidon2(modulus limbs) of accepted JWKS keys; init-once each
        signing_keys: Map<Field, PublicImmutable<bool, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress, circuit_vk_hash: Field) {
        self.storage.admin.initialize(admin);
        self.storage.circuit_vk_hash.initialize(circuit_vk_hash);
    }

    #[external("public")]
    fn add_signing_key(pubkey_hash: Field) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can add keys");
        self.storage.signing_keys.at(pubkey_hash).initialize(true);
    }

    /// Reverts for unattested keys (deploy idempotency probe).
    #[external("public")]
    #[view]
    fn has_signing_key(pubkey_hash: Field) -> bool {
        self.storage.signing_keys.at(pubkey_hash).read()
    }

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        _secret: Field,
    ) -> [Field; 3] {
        // The blob is unconstrained input (oracle) — everything below constrains it.
        // Safety: the vk is constrained by the stored vk hash (asserted by the
        // backend), the proof by the recursion constraint itself, and the three
        // trailing fields are the proof's public inputs (constrained by verification).
        let maybe_blob = unsafe {
            capsules::load::<[Field; BLOB_FIELDS]>(self.address, PROOF_CAPSULE_SLOT, user)
        };
        assert(maybe_blob.is_some(), "Missing org proof capsule");
        let blob = maybe_blob.unwrap();

        let mut vk: [Field; VK_FIELDS] = [0; VK_FIELDS];
        for i in 0..VK_FIELDS {
            vk[i] = blob[i];
        }
        let mut proof: [Field; PROOF_FIELDS] = [0; PROOF_FIELDS];
        for i in 0..PROOF_FIELDS {
            proof[i] = blob[VK_FIELDS + i];
        }
        let pubkey_hash = blob[VK_FIELDS + PROOF_FIELDS];
        let domain_packed = blob[VK_FIELDS + PROOF_FIELDS + 1];
        let nullifier = blob[VK_FIELDS + PROOF_FIELDS + 2];

        // The claim value Voice attaches must be the proven domain.
        assert(domain_packed == claim_value, "Claim value does not match proven domain");
        // Only admin-attested signing keys (reverts on unknown: uninitialized read).
        assert(self.storage.signing_keys.at(pubkey_hash).read(), "Unknown JWKS key");

        // Public inputs in circuit order: pub params, then return values.
        // Binding `user` here is what makes proofs non-replayable across accounts.
        let public_inputs = [user.to_field(), pubkey_hash, domain_packed, nullifier];
        std::verify_proof_with_type(
            vk,
            proof,
            public_inputs,
            self.storage.circuit_vk_hash.read(),
            PROOF_TYPE_HONK,
        );

        [claim_type, domain_packed, nullifier]
    }
}
