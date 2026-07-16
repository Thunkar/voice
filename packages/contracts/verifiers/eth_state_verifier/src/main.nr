use aztec::macros::aztec;

mod storage_proofs;

fn hex_char(nibble: u8) -> u8 {
    if nibble < 10 {
        48 + nibble
    } else {
        87 + nibble
    }
}

/// Recover the signer address of the EIP-191 "Voice binds 0x<account>" message
/// and assert the signature is valid. Shared by every EthStateVerifier claim.
fn recover_bound_signer(
    account_bytes: [u8; 32],
    pubkey_x: [u8; 32],
    pubkey_y: [u8; 32],
    signature: [u8; 64],
) -> Field {
    let mut message: [u8; 106] = [0; 106];
    let prefix: [u8; 28] = [
        0x19, 0x45, 0x74, 0x68, 0x65, 0x72, 0x65, 0x75, 0x6d, 0x20, 0x53, 0x69, 0x67, 0x6e,
        0x65, 0x64, 0x20, 0x4d, 0x65, 0x73, 0x73, 0x61, 0x67, 0x65, 0x3a, 0x0a, 0x37, 0x38,
    ];
    let payload_prefix: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    for i in 0..28 {
        message[i] = prefix[i];
    }
    for i in 0..14 {
        message[28 + i] = payload_prefix[i];
    }
    for i in 0..32 {
        message[42 + 2 * i] = hex_char(account_bytes[i] >> 4);
        message[42 + 2 * i + 1] = hex_char(account_bytes[i] & 15);
    }
    let message_hash = crate::storage_proofs::keccak::keccak256(message, 106);
    assert(
        std::ecdsa_secp256k1::verify_signature(pubkey_x, pubkey_y, signature, message_hash),
        "Invalid signature",
    );

    let mut pubkey_bytes: [u8; 64] = [0; 64];
    for i in 0..32 {
        pubkey_bytes[i] = pubkey_x[i];
        pubkey_bytes[32 + i] = pubkey_y[i];
    }
    let pubkey_hash = crate::storage_proofs::keccak::keccak256(pubkey_bytes, 64);
    let mut address: Field = 0;
    for i in 12..32 {
        address = address * 256 + (pubkey_hash[i] as Field);
    }
    address
}

fn bytes20_to_field(bytes: [u8; 20]) -> Field {
    let mut v: Field = 0;
    for i in 0..20 {
        v = v * 256 + (bytes[i] as Field);
    }
    v
}

/// Max execution-header RLP size we accept. Post-Pectra mainnet/Sepolia headers
/// run ~600 bytes (bloom 256 + 8 hash fields + smallints + 32-byte extraData cap).
pub global MAX_HEADER_LENGTH: u32 = 768;

/// Open an execution-block header: keccak it (the blockhash) and extract the
/// stateRoot, which sits at a fixed offset because the first four header items
/// have fixed widths:
///   0xf9 <len:2> ‖ 0xa0 parentHash(32) ‖ 0xa0 ommersHash(32)
///                ‖ 0x94 coinbase(20)   ‖ 0xa0 stateRoot(32) ‖ ...
/// Returns (state_root limbs in the MPT [u64;4] convention, blockhash hi/lo
/// as two 16-byte fields).
fn open_header(header: [u8; MAX_HEADER_LENGTH], header_length: u32) -> ([u64; 4], Field, Field) {
    assert(header[0] == 0xf9, "Header is not a 2-byte-length RLP list");
    let payload_length = (header[1] as u32) * 256 + (header[2] as u32);
    assert(header_length == payload_length + 3, "Header length mismatch");
    assert(header[3] == 0xa0, "Bad parentHash marker");
    assert(header[36] == 0xa0, "Bad ommersHash marker");
    assert(header[69] == 0x94, "Bad coinbase marker");
    assert(header[90] == 0xa0, "Bad stateRoot marker");

    // Same byte->u64 limb convention as the vendored keccak/MPT module.
    let mut root: [u64; 4] = [0; 4];
    for i in 0..4 {
        let mut limb: u64 = 0;
        for j in 0..8 {
            limb += (header[91 + i * 8 + j] as u64) << ((8 * j) as u64);
        }
        root[i] = limb;
    }

    let hash = crate::storage_proofs::keccak::keccak256(header, header_length);
    let mut hash_hi: Field = 0;
    let mut hash_lo: Field = 0;
    for i in 0..16 {
        hash_hi = hash_hi * 256 + (hash[i] as Field);
        hash_lo = hash_lo * 256 + (hash[16 + i] as Field);
    }
    (root, hash_hi, hash_lo)
}

/// EthStateVerifier — proof of ETH balance, anchored in real L1 state.
///
/// The user proves, in one private call:
///   1. **Ownership**: a personal_sign signature over
///      "Voice binds 0x<aztec account>" (same scheme as EthVerifier),
///   2. **Balance**: a Merkle-Patricia account proof that the signer's
///      address holds >= `claim_value` whole ETH, against an
///      **admin-attested L1 state root** (v1 anchor; upgradeable to a
///      permissionless L1->L2 blockhash message later — see PROGRESS.md).
///
/// MPT verification (keccak per node) runs in the private circuit — viable
/// because the vendored hasher builds on the keccakf1600 blackbox. The proof
/// material (signature, account leaf, trie nodes) travels in a capsule.
///
/// claim_value = threshold in whole ETH; unique_id = the address, so each
/// address backs at most one balance badge across all pseudonyms.
///
/// Two trust anchors for the L1 state root, chosen per proof by a capsule flag:
///   - **attested** (admin): for roots of chains the rollup does NOT settle on
///     (e.g. mainnet roots on a Sepolia rollup, Sepolia roots on a local net).
///   - **anchored** (trustless): the VoiceAnchor contract on the rollup's own
///     L1 reads `blockhash(n)` on-chain and sends (blockNumber, blockhash) as
///     an L1->L2 message; anyone may relay it into `anchor_root` (the consume
///     secret is a public constant). The proof then carries the block header
///     RLP in a capsule, and the circuit checks keccak(header) is an anchored
///     blockhash and reads the stateRoot out of the header — no trusted party
///     anywhere on the path.
#[aztec]
pub contract EthStateVerifier {
    use crate::storage_proofs::{
        account_hash::compute_account_hash,
        keccak::keccak256,
        path_verification::verify_path_section,
        slot_hash::compute_slot_hash,
        types::{Account, Node, StorageSlot},
        utils::to_nibbles,
    };
    use aztec::macros::{events::event, functions::{external, initializer, only_self, view}, storage::storage};
    use aztec::oracle::capsules;
    use aztec::protocol::{
        address::{AztecAddress, EthAddress},
        hash::{poseidon2_hash, sha256_to_field},
        traits::{Deserialize, ToField},
    };
    use aztec::state_vars::{Map, PublicImmutable};

    global CAPSULE_SLOT: Field = 1;
    global ENS_ACCOUNT_CAPSULE_SLOT: Field = 2;
    global ENS_STORAGE_CAPSULE_SLOT: Field = 3;
    global HEADER_CAPSULE_SLOT: Field = 4;
    /// Token-balance storage-proof capsule (the account side reuses slot 1's
    /// BalanceClaimHints — the account there is the *token contract*, not an EOA).
    global TOKEN_STORAGE_CAPSULE_SLOT: Field = 5;
    /// Enough for mainnet account/storage proofs with headroom. Because the MPT
    /// walk is now chunked across recursive private calls (see
    /// `verify_path_recursively`), a larger bound only means more recursion
    /// steps — no per-circuit cost — so we keep real-network headroom.
    global MAX_ACCOUNT_PROOF_LENGTH: u32 = 15;
    global MAX_STORAGE_PROOF_LENGTH: u32 = 10;

    /// MPT nodes verified per private circuit. The whole account+storage walk
    /// used to run inline in one `verify` circuit (~8 MB ACIR), which blew past
    /// the client Mega/Chonk size limit and desynced the private-kernel fold
    /// schedule (bb `process_hn_recursion_constraints` crash). We now verify
    /// `NUM_NODES_PER_CALL` nodes per circuit and recurse, mirroring
    /// aztec-packages `storage_proof_test_contract`. Nodes ride per-index
    /// capsules keyed `poseidon2([<sep>, index])`, scoped to `user`.
    global NUM_NODES_PER_CALL: u32 = 3;
    /// Capsule-key separators for the two MPT walks' per-node capsules. Distinct
    /// so an account-walk node can't be substituted for a storage-walk node.
    global ACCOUNT_NODE_SEP: Field = 200;
    global STORAGE_NODE_SEP: Field = 201;

    /// The well-known secret for consuming anchor messages: anchoring is
    /// permissionless by design, so the "secret" is a public constant and the
    /// L1 anchor contract requires secretHash == compute_secret_hash(1).
    global ANCHOR_SECRET: Field = 1;
    /// First 4 bytes of keccak256("anchor_root(uint256,bytes32)") — makes the
    /// message content unique to this scheme. Mirrored in VoiceAnchor.sol.
    global ANCHOR_SELECTOR: [u8; 4] = [0x2f, 0xae, 0x69, 0x73];

    global WEI_PER_ETH: Field = 1000000000000000000;

    global BALANCE_CLAIM_TYPE: Field = 7;
    global ENS_CLAIM_TYPE: Field = 8;
    /// ERC-20 fungible balance (holds >= threshold base units of a token) and
    /// ERC-721 collection membership (owns >= 1 NFT). Both are the same
    /// `mapping(address => uint) balanceOf` storage proof — ERC-721 mandates
    /// balanceOf too — so one code path serves both; the claim type only picks
    /// the badge. claim_value is the packed token/collection address.
    global TOKEN_BALANCE_CLAIM_TYPE: Field = 13;
    global NFT_HOLDER_CLAIM_TYPE: Field = 14;
    /// Aztec token-sale participant: the exact same `mapping(address => uint)`
    /// storage proof, but the contract + slot are PINNED to the sale auction hook
    /// (`AztecAuctionHook.totalPurchased`, configured via `set_sale_config` — the
    /// address differs Sepolia vs mainnet) and the bar is "> 0" (participated).
    /// claim_value is a passthrough marker; unique_id = the participating address.
    global SALE_CLAIM_TYPE: Field = 19;

    /// keccak256("eth") — second label of the namehash chain.
    global ETH_LABEL_HASH: [u8; 32] = [
        0x4f, 0x5b, 0x81, 0x27, 0x89, 0xfc, 0x60, 0x6b, 0xe1, 0xb3, 0xb1, 0x69, 0x08, 0xdb,
        0x13, 0xfc, 0x7a, 0x9a, 0xdf, 0x7c, 0xa7, 0x26, 0x41, 0xf8, 0x4d, 0x75, 0xb4, 0x70,
        0x69, 0xd3, 0xd7, 0xf0,
    ];

    // EIP-191 prefix "\x19Ethereum Signed Message:\n78" + "Voice binds 0x"
    global PREFIX: [u8; 28] = [
        0x19, 0x45, 0x74, 0x68, 0x65, 0x72, 0x65, 0x75, 0x6d, 0x20, 0x53, 0x69, 0x67, 0x6e,
        0x65, 0x64, 0x20, 0x4d, 0x65, 0x73, 0x73, 0x61, 0x67, 0x65, 0x3a, 0x0a, 0x37, 0x38,
    ];
    global PAYLOAD_PREFIX: [u8; 14] =
        [0x56, 0x6f, 0x69, 0x63, 0x65, 0x20, 0x62, 0x69, 0x6e, 0x64, 0x73, 0x20, 0x30, 0x78];
    global MSG_LEN: u32 = 106;

    /// Balance-claim capsule (slot 1).
    #[derive(Deserialize)]
    pub struct BalanceClaimHints {
        pubkey_x: [u8; 32],
        pubkey_y: [u8; 32],
        signature: [u8; 64],
        state_root: [u64; 4],
        /// false => state_root must be admin-attested; true => the header
        /// capsule (slot 4) must open to state_root under an anchored blockhash.
        anchored: bool,
        account: Account,
        /// Number of account-proof path nodes; the nodes themselves ride
        /// per-index capsules at `poseidon2([ACCOUNT_NODE_SEP, i])`.
        node_length: u32,
    }

    /// ENS account-proof capsule (slot 2). Split from the storage side because
    /// both proofs together exceed the single-capsule field limit.
    #[derive(Deserialize)]
    pub struct EnsAccountHints {
        state_root: [u64; 4],
        /// Same semantics as BalanceClaimHints.anchored.
        anchored: bool,
        registry: Account,
        /// Account-proof path length; nodes ride capsules at
        /// `poseidon2([ACCOUNT_NODE_SEP, i])`.
        account_node_length: u32,
    }

    /// Block-header capsule (slot 4), present only for anchored-mode proofs.
    #[derive(Deserialize)]
    pub struct HeaderHints {
        header: [u8; crate::MAX_HEADER_LENGTH],
        header_length: u32,
    }

    /// ENS storage-proof + signature capsule (slot 3).
    #[derive(Deserialize)]
    pub struct EnsStorageHints {
        pubkey_x: [u8; 32],
        pubkey_y: [u8; 32],
        signature: [u8; 64],
        owner_slot: StorageSlot,
        /// Storage-proof path length; nodes ride capsules at
        /// `poseidon2([STORAGE_NODE_SEP, i])`.
        storage_node_length: u32,
        /// The `.eth` second-level label bytes (e.g. "vitalik"), left-aligned.
        /// The namehash is recomputed in-circuit so the display name binds to
        /// the proven node.
        label: [u8; 31],
        label_length: u32,
    }

    /// Token-balance storage-proof capsule (slot 5). The account side (token
    /// contract account + signature + state root) reuses BalanceClaimHints at
    /// slot 1; this carries the storage proof of `balanceOf[signer]` plus the
    /// two user-declared parameters: the mapping's slot and the threshold.
    #[derive(Deserialize)]
    pub struct TokenStorageHints {
        value_slot: StorageSlot,
        /// Storage-proof path length; nodes ride capsules at
        /// `poseidon2([STORAGE_NODE_SEP, i])`.
        storage_node_length: u32,
        /// Declared storage slot of the `balanceOf` mapping (e.g. USDC = 9).
        /// The circuit derives keccak(pad32(signer) ‖ pad32(mapping_slot)) — a
        /// wrong slot just proves a value the holder doesn't have, so it can't
        /// inflate a balance, only fail the threshold.
        mapping_slot: Field,
        /// Minimum balance (base units) the holder claims; asserted `<=` proven.
        threshold: Field,
    }

    #[event]
    pub struct BlockhashAnchored {
        block_number: Field,
        hash_hi: Field,
        hash_lo: Field,
    }

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
        // ETH address of the ENS registry (as a Field), set at deploy.
        ens_registry: PublicImmutable<Field, Context>,
        // poseidon2 over the 4 state-root limbs; init-once per attested root
        attested_roots: Map<Field, PublicImmutable<bool, Context>, Context>,
        // The L1 VoiceAnchor contract this verifier accepts blockhash messages
        // from. Init-once via set_portal (the L1 side needs this contract's
        // address first, so it can't be a constructor arg).
        portal: PublicImmutable<EthAddress, Context>,
        // poseidon2([hash_hi, hash_lo]) -> L1 block number; init-once per
        // anchored blockhash (a hash anchors once, ever).
        anchored_blockhashes: Map<Field, PublicImmutable<Field, Context>, Context>,
        // Aztec token-sale AuctionHook address (as a Field) + the storage slot of
        // its `totalPurchased` mapping. Init-once via set_sale_config; the values
        // differ by chain (Sepolia hook slot 3, mainnet hook slot 2).
        sale_hook: PublicImmutable<Field, Context>,
        sale_slot: PublicImmutable<Field, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress, ens_registry: Field) {
        self.storage.admin.initialize(admin);
        self.storage.ens_registry.initialize(ens_registry);
    }

    /// Point this verifier at the L1 VoiceAnchor contract. Init-once: the
    /// anchor is immutable L1 code, so binding it once is the whole trust
    /// decision (auditable by anyone on L1).
    #[external("public")]
    fn set_portal(portal: EthAddress) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can set the portal");
        self.storage.portal.initialize(portal);
    }

    /// Bind the token-sale AuctionHook address + its `totalPurchased` mapping
    /// slot. Init-once, admin-only: pins which contract a SALE_CLAIM_TYPE proof
    /// must open, so participation can't be forged against another contract.
    #[external("public")]
    fn set_sale_config(hook: Field, slot: Field) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can set the sale config");
        self.storage.sale_hook.initialize(hook);
        self.storage.sale_slot.initialize(slot);
    }

    /// Consume a (blockNumber, blockhash) message from the L1 anchor and record
    /// the blockhash. Permissionless: the message secret is the public constant
    /// ANCHOR_SECRET, so anyone can relay an anchor once it's available.
    #[external("public")]
    fn anchor_root(
        block_number: Field,
        block_hash_hi: Field,
        block_hash_lo: Field,
        message_leaf_index: Field,
    ) {
        // Rebuild the content exactly as VoiceAnchor.sol hashes it:
        // sha256_to_field(selector ‖ blockNumber(32) ‖ blockhash(32)).
        let mut content_bytes: [u8; 68] = [0; 68];
        for i in 0..4 {
            content_bytes[i] = ANCHOR_SELECTOR[i];
        }
        let number_bytes: [u8; 32] = block_number.to_be_bytes();
        let hi_bytes: [u8; 16] = block_hash_hi.to_be_bytes();
        let lo_bytes: [u8; 16] = block_hash_lo.to_be_bytes();
        for i in 0..32 {
            content_bytes[4 + i] = number_bytes[i];
        }
        for i in 0..16 {
            content_bytes[36 + i] = hi_bytes[i];
            content_bytes[52 + i] = lo_bytes[i];
        }
        let content = sha256_to_field(content_bytes);

        self.context.consume_l1_to_l2_message(
            content,
            [ANCHOR_SECRET],
            self.storage.portal.read(),
            message_leaf_index,
        );

        let key = poseidon2_hash([block_hash_hi, block_hash_lo]);
        self.storage.anchored_blockhashes.at(key).initialize(block_number);
        self.emit(BlockhashAnchored { block_number, hash_hi: block_hash_hi, hash_lo: block_hash_lo });
    }

    /// L1 block number for an anchored blockhash; reverts when not anchored
    /// (probe pattern, like has_state_root).
    #[external("public")]
    #[view]
    fn get_anchored_block(hash_hi: Field, hash_lo: Field) -> Field {
        self.storage.anchored_blockhashes.at(poseidon2_hash([hash_hi, hash_lo])).read()
    }

    /// The bound L1 anchor; reverts while unset (deploy idempotency probe).
    #[external("public")]
    #[view]
    fn get_portal() -> EthAddress {
        self.storage.portal.read()
    }

    /// The pinned sale AuctionHook address; reverts while unset (deploy probe).
    #[external("public")]
    #[view]
    fn get_sale_hook() -> Field {
        self.storage.sale_hook.read()
    }

    /// Attest an L1 state root as a trust anchor for balance/ENS proofs.
    ///
    /// Why this exists next to the trustless anchor (grego asked): Aztec's
    /// BlockHeader carries no L1 state root (only its own trees + global
    /// vars), so a contract cannot read a recent L1 root for free, and the
    /// trustless VoiceAnchor path (anchor_root) can only reach the chain the
    /// rollup settles on — `blockhash()` is chain-local. Roots of OTHER chains
    /// (mainnet roots on a Sepolia rollup, Sepolia roots on a local network —
    /// which is what makes cross-chain proofs testable locally) still need the
    /// admin to vouch. Fully trusted, never expires: both documented as the
    /// residual risk of this path; prefer anchored proofs wherever possible.
    #[external("public")]
    fn attest_state_root(root: [u64; 4]) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can attest roots");
        let key = poseidon2_hash([
            root[0] as Field, root[1] as Field, root[2] as Field, root[3] as Field,
        ]);
        self.storage.attested_roots.at(key).initialize(true);
    }

    /// Reverts for unattested roots (deploy/test idempotency probe).
    #[external("public")]
    #[view]
    fn has_state_root(root: [u64; 4]) -> bool {
        let key = poseidon2_hash([
            root[0] as Field, root[1] as Field, root[2] as Field, root[3] as Field,
        ]);
        self.storage.attested_roots.at(key).read()
    }

    /// Voice's uniform verifier interface. Dispatches on claim_type:
    /// 7 = ETH balance (account proof), 8 = ENS ownership (account + storage
    /// proof), 13 = ERC-20 balance / 14 = ERC-721 holder (both a balanceOf
    /// storage proof against a token contract). All share the EIP-191 signer
    /// binding and the attested/anchored-root check; inlined here because the
    /// aztec macro only permits `self` in `#[external]`/`#[internal]` functions.
    /// Verify one MPT path in bounded chunks. Loads up to `NUM_NODES_PER_CALL`
    /// nodes from per-index capsules (`poseidon2([node_sep, i])`, scope `user`),
    /// hashes them against `parent` via `verify_path_section`, then recurses on
    /// itself until `num_total` nodes are consumed — returning the leaf hash and
    /// the nibble index reached. Keeping each circuit tiny is what lets the
    /// client fold the tx (see `NUM_NODES_PER_CALL`). Sound because every step
    /// asserts `hash == parent`, chaining back to the caller-supplied root; a
    /// bad hint just fails an assert (the tx never exists).
    #[only_self]
    #[external("private")]
    fn verify_path_recursively(
        node_sep: Field,
        num_processed: u32,
        num_total: u32,
        start_nibble_index: u32,
        parent_hash: [u64; 4],
        trie_key_nibbles: [u8; 64],
        scope: AztecAddress,
    ) -> ([u64; 4], u32) {
        let mut nodes: [Node; NUM_NODES_PER_CALL] = std::mem::zeroed();
        let remaining = num_total - num_processed;
        let to_process =
            if remaining > NUM_NODES_PER_CALL { NUM_NODES_PER_CALL } else { remaining };
        for i in 0..NUM_NODES_PER_CALL {
            if i < to_process {
                let key = poseidon2_hash([node_sep, (num_processed + i) as Field]);
                // Safety: hint — verify_path_section asserts hash == parent, so a
                // wrong node breaks the hash-chain to the root and aborts proving.
                nodes[i] = unsafe {
                    Node::deserialize(capsules::load(self.address, key, scope).unwrap())
                };
            }
        }

        let (child_hash, end_nibble_index) = verify_path_section(
            nodes,
            to_process,
            start_nibble_index,
            parent_hash,
            trie_key_nibbles,
        );

        let new_processed = num_processed + to_process;
        if new_processed == num_total {
            (child_hash, end_nibble_index)
        } else {
            EthStateVerifier::at(self.address)
                .verify_path_recursively(
                    node_sep,
                    new_processed,
                    num_total,
                    end_nibble_index,
                    child_hash,
                    trie_key_nibbles,
                    scope,
                )
                .call(self.context)
        }
    }

    #[external("private")]
    fn verify(
        user: AztecAddress,
        claim_type: Field,
        claim_value: Field,
        _secret: Field,
    ) -> [Field; 3] {
        let account_bytes: [u8; 32] = user.to_field().to_be_bytes();

        if claim_type != ENS_CLAIM_TYPE {
          if claim_type == BALANCE_CLAIM_TYPE {
            // ── ETH balance ─────────────────────────────────────────────
            // Safety: hints — signature, root attestation and MPT walk constrain all.
            let hints = unsafe {
                capsules::load::<BalanceClaimHints>(self.address, CAPSULE_SLOT, user)
            }
                .unwrap();

            let address = crate::recover_bound_signer(
                account_bytes,
                hints.pubkey_x,
                hints.pubkey_y,
                hints.signature,
            );
            assert(
                address == crate::bytes20_to_field(hints.account.address),
                "Signature does not match proven account",
            );

            if hints.anchored {
                // Trustless anchor: the header capsule must keccak to an
                // anchored L1 blockhash and carry this exact state root.
                let header = unsafe {
                    capsules::load::<HeaderHints>(self.address, HEADER_CAPSULE_SLOT, user)
                }
                    .unwrap();
                let (header_root, hash_hi, hash_lo) =
                    crate::open_header(header.header, header.header_length);
                assert_eq(header_root, hints.state_root, "Header does not carry this state root");
                let _ = self
                    .storage
                    .anchored_blockhashes
                    .at(poseidon2_hash([hash_hi, hash_lo]))
                    .read();
            } else {
                let root_key = poseidon2_hash([
                    hints.state_root[0] as Field,
                    hints.state_root[1] as Field,
                    hints.state_root[2] as Field,
                    hints.state_root[3] as Field,
                ]);
                let _ = self.storage.attested_roots.at(root_key).read();
            }

            assert(hints.node_length <= MAX_ACCOUNT_PROOF_LENGTH, "Account proof too long");
            let trie_key = keccak256(hints.account.address, 20);
            let (leaf_hash, leaf_nibble_index) = EthStateVerifier::at(self.address)
                .verify_path_recursively(
                    ACCOUNT_NODE_SEP,
                    0,
                    hints.node_length,
                    0,
                    hints.state_root,
                    to_nibbles(trie_key),
                    user,
                )
                .call(self.context);
            assert_eq(leaf_hash, compute_account_hash(hints.account, leaf_nibble_index, trie_key));

            // Balance is left-aligned RLP bytes; only the first balance_length count.
            let mut balance: Field = 0;
            for i in 0..32 {
                if (i as u8) < hints.account.balance_length {
                    balance = balance * 256 + (hints.account.balance[i] as Field);
                }
            }
            // Bound the threshold so `claim_value * WEI_PER_ETH` can't wrap the
            // u128 cast (would let an absurd claim_value pass). 1e9 ETH is far
            // above total supply; a real account balance never approaches it.
            assert((claim_value as u64) < 1_000_000_000, "Threshold implausibly large");
            assert(
                (balance as u128) >= (claim_value * WEI_PER_ETH) as u128,
                "Balance below claimed threshold",
            );

            [BALANCE_CLAIM_TYPE, claim_value, address]
          } else {
            // ── ERC-20 balance / ERC-721 holder (claim types 13 / 14) ────
            // Same balanceOf storage proof for both; the claim type only picks
            // the badge. Fail closed on any other type routed here.
            assert(
                (claim_type == TOKEN_BALANCE_CLAIM_TYPE)
                    | (claim_type == NFT_HOLDER_CLAIM_TYPE)
                    | (claim_type == SALE_CLAIM_TYPE),
                "Unsupported claim type",
            );
            // Account side (token contract + signature + root) at slot 1;
            // storage side (balanceOf proof + params) at slot 5.
            // Safety: hints — signature, root attestation and two MPT walks constrain all.
            let acct = unsafe {
                capsules::load::<BalanceClaimHints>(self.address, CAPSULE_SLOT, user)
            }
                .unwrap();
            let stor = unsafe {
                capsules::load::<TokenStorageHints>(
                    self.address,
                    TOKEN_STORAGE_CAPSULE_SLOT,
                    user,
                )
            }
                .unwrap();

            let address = crate::recover_bound_signer(
                account_bytes,
                acct.pubkey_x,
                acct.pubkey_y,
                acct.signature,
            );

            if acct.anchored {
                let header = unsafe {
                    capsules::load::<HeaderHints>(self.address, HEADER_CAPSULE_SLOT, user)
                }
                    .unwrap();
                let (header_root, hash_hi, hash_lo) =
                    crate::open_header(header.header, header.header_length);
                assert_eq(header_root, acct.state_root, "Header does not carry this state root");
                let _ = self
                    .storage
                    .anchored_blockhashes
                    .at(poseidon2_hash([hash_hi, hash_lo]))
                    .read();
            } else {
                let root_key = poseidon2_hash([
                    acct.state_root[0] as Field,
                    acct.state_root[1] as Field,
                    acct.state_root[2] as Field,
                    acct.state_root[3] as Field,
                ]);
                let _ = self.storage.attested_roots.at(root_key).read();
            }

            // 1) account proof → the token contract's storage root.
            assert(acct.node_length <= MAX_ACCOUNT_PROOF_LENGTH, "Account proof too long");
            let acct_trie_key = keccak256(acct.account.address, 20);
            let (acct_leaf, acct_nibble_index) = EthStateVerifier::at(self.address)
                .verify_path_recursively(
                    ACCOUNT_NODE_SEP,
                    0,
                    acct.node_length,
                    0,
                    acct.state_root,
                    to_nibbles(acct_trie_key),
                    user,
                )
                .call(self.context);
            assert_eq(
                acct_leaf,
                compute_account_hash(acct.account, acct_nibble_index, acct_trie_key),
            );

            // 2) storage proof of balanceOf[signer]. The mapping slot is
            //    keccak(pad32(signer) ‖ pad32(mapping_slot)); the trie is keyed
            //    by keccak(slot). Binding the signer's own address here is what
            //    makes the balance un-borrowable.
            let addr_bytes: [u8; 32] = address.to_be_bytes();
            let slot_bytes: [u8; 32] = stor.mapping_slot.to_be_bytes();
            let mut key_preimage: [u8; 64] = [0; 64];
            for i in 0..32 {
                key_preimage[i] = addr_bytes[i];
                key_preimage[32 + i] = slot_bytes[i];
            }
            let storage_slot = keccak256(key_preimage, 64);
            let storage_trie_key = keccak256(storage_slot, 32);
            assert(
                stor.storage_node_length <= MAX_STORAGE_PROOF_LENGTH,
                "Storage proof too long",
            );
            let (slot_leaf, slot_nibble_index) = EthStateVerifier::at(self.address)
                .verify_path_recursively(
                    STORAGE_NODE_SEP,
                    0,
                    stor.storage_node_length,
                    0,
                    acct.account.storage_hash,
                    to_nibbles(storage_trie_key),
                    user,
                )
                .call(self.context);
            assert_eq(
                slot_leaf,
                compute_slot_hash(stor.value_slot, slot_nibble_index, storage_trie_key),
            );

            // Proven balance (big-endian bytes) must meet the claimed threshold.
            let mut balance: Field = 0;
            for i in 0..32 {
                if (i as u8) < stor.value_slot.value_length {
                    balance = balance * 256 + (stor.value_slot.value[i] as Field);
                }
            }
            // The proven contract address, bound by the account proof.
            let token_field = crate::bytes20_to_field(acct.account.address);

            if claim_type == SALE_CLAIM_TYPE {
                // Token-sale participant: pin the contract + slot to the sale hook
                // config (so this can't be forged against another contract) and
                // require any nonzero purchase. claim_value is a passthrough
                // marker; the address is the per-participant nullifier.
                assert(token_field == self.storage.sale_hook.read(), "Not the sale hook contract");
                assert(stor.mapping_slot == self.storage.sale_slot.read(), "Wrong sale storage slot");
                assert((balance as u128) >= 1, "Address did not participate in the sale");
                [SALE_CLAIM_TYPE, claim_value, address]
            } else {
                assert(
                    (balance as u128) >= (stor.threshold as u128),
                    "Balance below claimed threshold",
                );
                // The badge IS the token/collection address (bound by the account
                // proof), so the public claim can't misname which asset was proven.
                assert(claim_value == token_field, "Claim value is not the proven token");
                [claim_type, claim_value, address]
            }
          }
        } else {
            // ── ENS ownership: two-level proof (registry account → owner slot).
            // The namehash is recomputed in-circuit from the label so the
            // display name is bound to the proven node. claim_value = packed
            // label; unique_id = namehash.
            // Safety: hints — signature, root attestation and two MPT walks constrain all.
        // Two capsules (single-capsule field limit): account proof @ slot 2,
        // storage proof + signature @ slot 3.
        let acct = unsafe {
            capsules::load::<EnsAccountHints>(self.address, ENS_ACCOUNT_CAPSULE_SLOT, user)
        }
            .unwrap();
        let hints = unsafe {
            capsules::load::<EnsStorageHints>(self.address, ENS_STORAGE_CAPSULE_SLOT, user)
        }
            .unwrap();

        let address = crate::recover_bound_signer(
            account_bytes,
            hints.pubkey_x,
            hints.pubkey_y,
            hints.signature,
        );

        if acct.anchored {
            let header = unsafe {
                capsules::load::<HeaderHints>(self.address, HEADER_CAPSULE_SLOT, user)
            }
                .unwrap();
            let (header_root, hash_hi, hash_lo) =
                crate::open_header(header.header, header.header_length);
            assert_eq(header_root, acct.state_root, "Header does not carry this state root");
            let _ = self
                .storage
                .anchored_blockhashes
                .at(poseidon2_hash([hash_hi, hash_lo]))
                .read();
        } else {
            let root_key = poseidon2_hash([
                acct.state_root[0] as Field,
                acct.state_root[1] as Field,
                acct.state_root[2] as Field,
                acct.state_root[3] as Field,
            ]);
            let _ = self.storage.attested_roots.at(root_key).read();
        }

        // The registry account must be the canonical ENS registry.
        assert(
            crate::bytes20_to_field(acct.registry.address) == self.storage.ens_registry.read(),
            "Not the ENS registry",
        );

        // 1) account proof → the registry's storage root.
        assert(
            acct.account_node_length <= MAX_ACCOUNT_PROOF_LENGTH,
            "Account proof too long",
        );
        let acct_trie_key = keccak256(acct.registry.address, 20);
        let (acct_leaf, acct_nibble_index) = EthStateVerifier::at(self.address)
            .verify_path_recursively(
                ACCOUNT_NODE_SEP,
                0,
                acct.account_node_length,
                0,
                acct.state_root,
                to_nibbles(acct_trie_key),
                user,
            )
            .call(self.context);
        assert_eq(
            acct_leaf,
            compute_account_hash(acct.registry, acct_nibble_index, acct_trie_key),
        );

        // Recompute the ENS namehash from the label so the claimed display name
        // is cryptographically bound to the proven node:
        //   labelhash = keccak(label)
        //   eth_node  = keccak(0^32 ‖ keccak("eth"))     [ETH_LABEL_HASH]
        //   node      = keccak(eth_node ‖ labelhash)
        let mut label_bytes: [u8; 31] = [0; 31];
        for i in 0..31 {
            label_bytes[i] = hints.label[i];
        }
        let labelhash = keccak256(label_bytes, hints.label_length);
        let mut eth_node_preimage: [u8; 64] = [0; 64];
        for i in 0..32 {
            eth_node_preimage[32 + i] = ETH_LABEL_HASH[i];
        }
        let eth_node = keccak256(eth_node_preimage, 64);
        let mut node_preimage: [u8; 64] = [0; 64];
        for i in 0..32 {
            node_preimage[i] = eth_node[i];
            node_preimage[32 + i] = labelhash[i];
        }
        let node = keccak256(node_preimage, 64);

        // Mapping slot for records[node] (mapping @ slot 0): keccak(node ‖ 0).
        let mut slot_preimage: [u8; 64] = [0; 64];
        for i in 0..32 {
            slot_preimage[i] = node[i];
        }
        let storage_slot = keccak256(slot_preimage, 64);
        // The storage TRIE is keyed by keccak(slot) — a second hash.
        let storage_trie_key = keccak256(storage_slot, 32);
        assert(
            hints.storage_node_length <= MAX_STORAGE_PROOF_LENGTH,
            "Storage proof too long",
        );
        let (slot_leaf, slot_nibble_index) = EthStateVerifier::at(self.address)
            .verify_path_recursively(
                STORAGE_NODE_SEP,
                0,
                hints.storage_node_length,
                0,
                acct.registry.storage_hash,
                to_nibbles(storage_trie_key),
                user,
            )
            .call(self.context);
        assert_eq(
            slot_leaf,
            compute_slot_hash(hints.owner_slot, slot_nibble_index, storage_trie_key),
        );

        // The stored owner must be the signer.
        let mut owner: Field = 0;
        for i in 0..32 {
            if (i as u8) < hints.owner_slot.value_length {
                owner = owner * 256 + (hints.owner_slot.value[i] as Field);
            }
        }
        assert(owner == address, "Signer does not own this ENS name");

        // claim_value must be the packed label (display name bound to the node).
        // Right-aligned over the real length, matching stringToFields / the
        // domain packing used by the other verifiers.
        let mut packed_label: Field = 0;
        for i in 0..31 {
            if (i as u32) < hints.label_length {
                packed_label = packed_label * 256 + (label_bytes[i] as Field);
            }
        }
        assert(claim_value == packed_label, "Claim value is not the proven ENS label");

        // namehash (top 31 bytes) is the per-name nullifier.
        let mut node_field: Field = 0;
        for i in 0..31 {
            node_field = node_field * 256 + (node[i] as Field);
        }
            [ENS_CLAIM_TYPE, claim_value, node_field]
        }
    }
}
