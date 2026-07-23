use aztec::macros::aztec;

mod commitments;

/// ZkPassportVerifier — Voice's self-sovereign passport verifier (claim types
/// 1 = nationality, 2 = age 18+).
///
/// Verifies a zkPassport "compressed" outer proof (`outer_count_5`, a ZK
/// UltraHonk proof that recursively wraps the 3 base subproofs + 2 disclosure
/// subproofs) with `std::verify_proof_with_type(.., PROOF_TYPE_HONK_ZK)` inside
/// a private function. The proof + vk + its public inputs travel in a capsule
/// (they're private inputs — nothing about them hits the chain).
///
/// Trust anchors (the one admin path is a single init-once `set_portal` — the
/// same deploy-order accommodation EthStateVerifier makes; everything else is
/// immutable or permissionless):
///   - `circuit_vk_hash` (immutable ctor arg): pins the exact outer circuit.
///   - `service_scope` / `service_subscope` (immutable ctor args): pin the proof
///     to Voice's scope, so the nullifier is Voice-scoped and a proof made for
///     another app can't mint a badge here.
///   - `valid_cert_roots` / `valid_circuit_roots`: zkPassport's Ethereum registry
///     roots, mirrored **permissionlessly** into L2 by `anchor_registry_root`
///     (which consumes an L1->L2 message from the `RegistryAnchor` bound once via
///     `set_portal` — a twin of VoiceAnchor). Anyone relays (Voice even sponsors +
///     rewards it via `reward_registry_anchor`); the roots are exactly what
///     Ethereum's RootRegistry publishes. A proof whose roots were never anchored
///     is rejected.
///
/// Replay protection: the query binds the claiming Aztec account
/// (`.bind("user_address", account)`), and `verify` recomputes that bind
/// commitment from `user` and requires it among the proof's param commitments.
///
/// Implements Voice's uniform verifier interface:
///   verify(user, claim_type, claim_value, secret) -> [claim_type, claim_value, unique_id]
/// where unique_id = the per-passport scoped nullifier.
#[aztec]
pub contract ZkPassportVerifier {
    use crate::commitments::{
        age_commitment, bind_commitment, disclose_commitment, MAX_MRZ_LENGTH,
        NATIONALITY_LENGTH, PASSPORT_NATIONALITY_INDEX,
    };
    use aztec::macros::{events::event, functions::{external, initializer, view}, storage::storage};
    use aztec::oracle::capsules;
    use aztec::protocol::{
        address::{AztecAddress, EthAddress},
        hash::sha256_to_field,
        traits::{Deserialize, ToField},
    };
    use aztec::state_vars::{Map, PublicImmutable};

    /// UltraHonk ZK artifact sizes at aztec v5.0.1 / bb 5.0.0 for the zkpassport
    /// `outer_count_5` circuit (the `noir-recursive` / ZK target). vk = 115
    /// fields, ZK proof = 458 fields (bb's `create_honk_recursion_constraints`
    /// enforces this at VK-gen; 508 was the old bb-4.2 figure), 10 public inputs.
    global VK_FIELDS: u32 = 115;
    global PROOF_FIELDS: u32 = 458;
    global PUBLIC_INPUTS: u32 = 10;
    /// vk ‖ proof ‖ public_inputs
    global CORE_BLOB_FIELDS: u32 = 583;
    /// `PROOF_TYPE_HONK_ZK` in bb 5.0.0 (was 7 at bb 4.2). The zkpassport outer
    /// circuit proves with the ZK poseidon2-transcript UltraHonk flavor.
    global PROOF_TYPE_HONK_ZK: u32 = 6;

    /// Core blob (vk‖proof‖public_inputs) at slot 1; the disclose preimage
    /// (mask + disclosed MRZ bytes, country claim only) at slot 2. Both scoped
    /// to `user`, like every Voice verifier capsule.
    global PROOF_CAPSULE_SLOT: Field = 1;
    global DISCLOSE_CAPSULE_SLOT: Field = 2;

    global NATIONALITY_CLAIM_TYPE: Field = 1;
    global AGE_CLAIM_TYPE: Field = 2;
    /// Voice proves "18 or older" — min age 18, no upper bound.
    global MIN_AGE: u8 = 18;

    // Outer-proof public-input layout (see zkpassport outer/count_5/src/main.nr):
    //   [0] certificate_registry_root  [1] circuit_registry_root
    //   [2] current_date  [3] service_scope  [4] service_subscope
    //   [5],[6] param_commitments  [7] nullifier_type
    //   [8] scoped_nullifier  [9] oprf_pk_hash
    global PI_CERT_ROOT: u32 = 0;
    global PI_CIRCUIT_ROOT: u32 = 1;
    global PI_SERVICE_SCOPE: u32 = 3;
    global PI_SERVICE_SUBSCOPE: u32 = 4;
    global PI_PARAM_COMMITMENT_0: u32 = 5;
    global PI_PARAM_COMMITMENT_1: u32 = 6;
    global PI_NULLIFIER_TYPE: u32 = 7;
    global PI_SCOPED_NULLIFIER: u32 = 8;
    // zkPassport NullifierType values (matches `@zkpassport/utils`): 0 non-salted,
    // 1 salted (vOPRF), 2 non-salted-mock, 3 salted-mock. Real passports emit 0
    // (or 1 on vOPRF); ZKR *sandbox* passports emit the mock twin (+2). The
    // accepted type is a constructor arg (`accepted_nullifier_type`) so one
    // contract serves prod (0), dev/sandbox (2), and a future vOPRF switch (1/3)
    // without a code change — see the constructor.

    /// The well-known secret for consuming registry-anchor messages: anchoring
    /// is permissionless, so the "secret" is a public constant and RegistryAnchor
    /// requires secretHash == compute_secret_hash(1).
    global ANCHOR_SECRET: Field = 1;
    /// keccak256("anchor_registry_root(bytes32,bytes32)")[0..4] — mirrored in
    /// RegistryAnchor.sol. Namespaces the message content.
    global ANCHOR_SELECTOR: [u8; 4] = [0x49, 0x70, 0xc9, 0x41];

    /// Disclose preimage capsule (slot 2, country claim only). The circuit
    /// recomputes the disclose commitment from these and checks it appears among
    /// the proof's param commitments, binding the revealed nationality bytes.
    #[derive(Deserialize)]
    pub struct DiscloseTail {
        mask: [u8; MAX_MRZ_LENGTH],
        disclosed_bytes: [u8; MAX_MRZ_LENGTH],
    }

    #[event]
    pub struct RootsAnchored {
        cert_root: Field,
        circuit_root: Field,
    }

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
        circuit_vk_hash: PublicImmutable<Field, Context>,
        service_scope: PublicImmutable<Field, Context>,
        service_subscope: PublicImmutable<Field, Context>,
        // The zkPassport NullifierType this verifier accepts (see the NullifierType
        // note above): 0 prod non-salted, 2 dev/sandbox mock, 1/3 for vOPRF later.
        accepted_nullifier_type: PublicImmutable<Field, Context>,
        // The L1 RegistryAnchor this verifier accepts root messages from. Bound
        // once via `set_portal` (admin, init-once): RegistryAnchor bakes this
        // contract's address as its L2 recipient, so it can't be deployed until
        // this contract exists — the same deploy-order circularity EthStateVerifier
        // resolves with set_portal. Binding it once is the whole trust decision
        // (auditable on L1). No path ever changes it after.
        registry_portal: PublicImmutable<EthAddress, Context>,
        // Registry roots proven-current on Ethereum and relayed in permissionlessly.
        // Init-once per root (a root anchors once; rotations anchor the new root).
        valid_cert_roots: Map<Field, PublicImmutable<bool, Context>, Context>,
        valid_circuit_roots: Map<Field, PublicImmutable<bool, Context>, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(
        circuit_vk_hash: Field,
        service_scope: Field,
        service_subscope: Field,
        // Accepted zkPassport NullifierType: 0 (non-salted) for real passports,
        // 2 (non-salted-mock) for a ZKR sandbox/dev deploy, 1/3 once Voice moves
        // to vOPRF (salted). Pinned at deploy; `verify` asserts the proof matches.
        accepted_nullifier_type: Field,
        admin: AztecAddress,
    ) {
        self.storage.admin.initialize(admin);
        self.storage.circuit_vk_hash.initialize(circuit_vk_hash);
        self.storage.service_scope.initialize(service_scope);
        self.storage.service_subscope.initialize(service_subscope);
        self.storage.accepted_nullifier_type.initialize(accepted_nullifier_type);
    }

    /// Point this verifier at the L1 RegistryAnchor. Init-once, admin-only — see
    /// the storage comment for why the anchor address can't be a constructor arg.
    #[external("public")]
    fn set_portal(portal: EthAddress) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can set the portal");
        self.storage.registry_portal.initialize(portal);
    }

    /// Consume a (certRoot, circuitRoot) message from the L1 RegistryAnchor and
    /// record both roots as valid. Permissionless: the message secret is the
    /// public constant ANCHOR_SECRET, so anyone can relay a root update once
    /// RegistryAnchor has posted it (Voice sponsors + rewards it via
    /// `reward_registry_anchor`).
    #[external("public")]
    fn anchor_registry_root(cert_root: Field, circuit_root: Field, message_leaf_index: Field) {
        // Rebuild the content exactly as RegistryAnchor.sol hashes it:
        // sha256_to_field(selector ‖ certRoot(32) ‖ circuitRoot(32)).
        let mut content_bytes: [u8; 68] = [0; 68];
        for i in 0..4 {
            content_bytes[i] = ANCHOR_SELECTOR[i];
        }
        let cert_bytes: [u8; 32] = cert_root.to_be_bytes();
        let circuit_bytes: [u8; 32] = circuit_root.to_be_bytes();
        for i in 0..32 {
            content_bytes[4 + i] = cert_bytes[i];
            content_bytes[36 + i] = circuit_bytes[i];
        }
        let content = sha256_to_field(content_bytes);

        self.context.consume_l1_to_l2_message(
            content,
            [ANCHOR_SECRET],
            self.storage.registry_portal.read(),
            message_leaf_index,
        );

        self.storage.valid_cert_roots.at(cert_root).initialize(true);
        self.storage.valid_circuit_roots.at(circuit_root).initialize(true);
        self.emit(RootsAnchored { cert_root, circuit_root });
    }

    /// Reverts for un-anchored roots (deploy/test idempotency probe).
    #[external("public")]
    #[view]
    fn has_cert_root(root: Field) -> bool {
        self.storage.valid_cert_roots.at(root).read()
    }

    #[external("public")]
    #[view]
    fn has_circuit_root(root: Field) -> bool {
        self.storage.valid_circuit_roots.at(root).read()
    }

    /// The bound L1 RegistryAnchor (deploy idempotency probe).
    #[external("public")]
    #[view]
    fn get_portal() -> EthAddress {
        self.storage.registry_portal.read()
    }

    #[external("private")]
    fn verify(user: AztecAddress, claim_type: Field, claim_value: Field, _secret: Field) -> [Field; 3] {
        // The blob is unconstrained oracle input; everything below constrains it.
        // Safety: the vk is constrained by the stored vk hash (asserted by the
        // backend), the proof by the recursion constraint, and the public inputs
        // by the checks + verification below.
        let maybe_blob = unsafe {
            capsules::load::<[Field; CORE_BLOB_FIELDS]>(self.address, PROOF_CAPSULE_SLOT, user)
        };
        assert(maybe_blob.is_some(), "Missing zkpassport proof capsule");
        let blob = maybe_blob.unwrap();

        let mut vk: [Field; VK_FIELDS] = [0; VK_FIELDS];
        for i in 0..VK_FIELDS {
            vk[i] = blob[i];
        }
        let mut proof: [Field; PROOF_FIELDS] = [0; PROOF_FIELDS];
        for i in 0..PROOF_FIELDS {
            proof[i] = blob[VK_FIELDS + i];
        }
        let mut public_inputs: [Field; PUBLIC_INPUTS] = [0; PUBLIC_INPUTS];
        for i in 0..PUBLIC_INPUTS {
            public_inputs[i] = blob[VK_FIELDS + PROOF_FIELDS + i];
        }

        // 1) Registry roots must be ones anchored permissionlessly from Ethereum
        //    (reverts on an unknown root: uninitialized read). This is the whole
        //    root of trust — it's what makes the passport a *real* one.
        let _ = self.storage.valid_cert_roots.at(public_inputs[PI_CERT_ROOT]).read();
        let _ = self.storage.valid_circuit_roots.at(public_inputs[PI_CIRCUIT_ROOT]).read();

        // 2) Scope pinned to Voice — otherwise a proof scoped to another app
        //    (different nullifier namespace) could mint a badge here.
        assert(
            public_inputs[PI_SERVICE_SCOPE] == self.storage.service_scope.read(),
            "Wrong service scope",
        );
        assert(
            public_inputs[PI_SERVICE_SUBSCOPE] == self.storage.service_subscope.read(),
            "Wrong service subscope",
        );

        // 3) Nullifier type must be the one this verifier was deployed to accept
        //    (prod 0 / sandbox 2 / vOPRF 1/3 — a constructor arg), and the scoped
        //    nullifier (the per-passport unique_id) must be non-zero.
        assert(
            public_inputs[PI_NULLIFIER_TYPE] == self.storage.accepted_nullifier_type.read(),
            "Unexpected nullifier type",
        );
        let scoped_nullifier = public_inputs[PI_SCOPED_NULLIFIER];
        assert(scoped_nullifier != 0, "Zero scoped nullifier");

        let pc0 = public_inputs[PI_PARAM_COMMITMENT_0];
        let pc1 = public_inputs[PI_PARAM_COMMITMENT_1];

        // 4) Replay binding: the account this claim is for must be the one the
        //    proof was bound to (membership over the 2 commitments — order is
        //    query-dependent).
        let bind = bind_commitment(user.to_field());
        assert((pc0 == bind) | (pc1 == bind), "Proof not bound to this account");

        // 5) Constraint commitment per claim type, and bind claim_value.
        let out_value = if claim_type == AGE_CLAIM_TYPE {
            let age = age_commitment(MIN_AGE, 0);
            assert((pc0 == age) | (pc1 == age), "Missing age>=18 commitment");
            // Binary "18 or older" badge — claim_value is a passthrough marker.
            claim_value
        } else {
            assert(claim_type == NATIONALITY_CLAIM_TYPE, "Unsupported claim type");
            // Safety: the disclose commitment (recomputed below) is asserted to
            // appear among the proof's param commitments, so these bytes are the
            // ones actually disclosed by the passport.
            let tail = unsafe {
                capsules::load::<DiscloseTail>(self.address, DISCLOSE_CAPSULE_SLOT, user)
            }
                .unwrap();
            let disclose = disclose_commitment(tail.mask, tail.disclosed_bytes);
            assert((pc0 == disclose) | (pc1 == disclose), "Missing nationality disclosure commitment");
            // The claim value must be the disclosed nationality (alpha-3, packed
            // big-endian over its 3 bytes — same as getCountryWeightedSum).
            let mut nationality: Field = 0;
            for i in 0..NATIONALITY_LENGTH {
                nationality =
                    nationality * 256 + (tail.disclosed_bytes[PASSPORT_NATIONALITY_INDEX + i] as Field);
            }
            assert(claim_value == nationality, "Claim value is not the disclosed nationality");
            nationality
        };

        // 6) Verify the recursive proof. The backend asserts vk hashes to the
        //    pinned circuit_vk_hash, so a proof from any other circuit is rejected.
        std::verify_proof_with_type(
            vk,
            proof,
            public_inputs,
            self.storage.circuit_vk_hash.read(),
            PROOF_TYPE_HONK_ZK,
        );

        [claim_type, out_value, scoped_nullifier]
    }
}
