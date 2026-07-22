// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Aztec Inbox interface (v5 ABI, see the l1-artifacts InboxAbi). Same shape
// VoiceAnchor uses.
interface IInbox {
    struct L2Actor {
        bytes32 actor;
        uint256 version;
    }

    function sendL2Message(L2Actor calldata recipient, bytes32 content, bytes32 secretHash)
        external
        returns (bytes32, uint256);
}

/// zkPassport's on-chain RootRegistry. `latestRoot(registryId)` returns the
/// current published Merkle root for a registry (this is the exact value the
/// SDK's `getLatestCertificateRoot` / `getLatestCircuitRoot` read, and the same
/// root a passport proof commits to in its `certificate_registry_root` /
/// `circuit_registry_root` public inputs). Registry ids: 1 = certificate,
/// 2 = circuit (CERTIFICATE_REGISTRY_ID / CIRCUIT_REGISTRY_ID in the zkpassport
/// utils package).
interface IRootRegistry {
    function latestRoot(bytes32 registryId) external view returns (bytes32);
}

/// RegistryAnchor — the trustless L1->L2 anchor for zkPassport's registry roots,
/// the self-sovereign twin of VoiceAnchor.
///
/// Anyone can call `anchorRoots(l2Recipient)`: the contract reads the current
/// certificate + circuit registry roots ON-CHAIN from the zkPassport
/// RootRegistry (so the roots are exactly what Ethereum's registry publishes —
/// no caller can substitute a fake CSCA/circuit tree) and posts them to the L2
/// `ZkPassportVerifier` as an L1->L2 message. On L2,
/// `ZkPassportVerifier.anchor_registry_root` consumes the message — with a
/// public, well-known secret, so relaying is permissionless too — and records
/// both roots as valid. Passport claims then require their proof's roots to be
/// among the anchored ones. No trust anywhere on the path.
///
/// The L2 recipient (`L2_VERIFIER`) is baked in at construction — identical to
/// VoiceAnchor. The verifier binds this contract's address once via its admin
/// `set_portal`, so the deploy order is: verifier → this anchor → set_portal.
contract RegistryAnchor {
    IInbox public immutable INBOX;
    IRootRegistry public immutable ROOT_REGISTRY;
    bytes32 public immutable L2_VERIFIER;
    uint256 public immutable L2_VERSION;

    bytes32 private constant CERTIFICATE_REGISTRY_ID = bytes32(uint256(1));
    bytes32 private constant CIRCUIT_REGISTRY_ID = bytes32(uint256(2));

    /// keccak256("anchor_registry_root(bytes32,bytes32)")[0..4], mirrored in the
    /// L2 verifier's ANCHOR_SELECTOR. Namespaces the message content.
    bytes4 private constant ANCHOR_SELECTOR = 0x4970c941;

    event RootsAnchored(
        bytes32 certRoot, bytes32 circuitRoot, bytes32 messageHash, uint256 messageIndex
    );

    constructor(IInbox inbox, IRootRegistry rootRegistry, bytes32 l2Verifier, uint256 l2Version) {
        INBOX = inbox;
        ROOT_REGISTRY = rootRegistry;
        L2_VERIFIER = l2Verifier;
        L2_VERSION = l2Version;
    }

    /// Post (certificateRoot, circuitRoot) to the L2 verifier. `secretHash` must
    /// be the hash of the well-known ANCHOR_SECRET (= 1) — computed off-chain
    /// because it is an Aztec poseidon2 hash; passing anything else only makes
    /// the message unconsumable, it can never anchor a wrong root.
    function anchorRoots(bytes32 secretHash)
        external
        returns (bytes32 certRoot, bytes32 circuitRoot, bytes32 messageHash, uint256 messageIndex)
    {
        certRoot = ROOT_REGISTRY.latestRoot(CERTIFICATE_REGISTRY_ID);
        circuitRoot = ROOT_REGISTRY.latestRoot(CIRCUIT_REGISTRY_ID);
        require(certRoot != bytes32(0), "RegistryAnchor: no certificate root");
        require(circuitRoot != bytes32(0), "RegistryAnchor: no circuit root");

        // Matches sha256_to_field in the L2 verifier: sha256 truncated to its
        // first 31 bytes (>> 8) so it fits a BN254 field element.
        bytes32 content = bytes32(
            uint256(sha256(abi.encodePacked(ANCHOR_SELECTOR, certRoot, circuitRoot))) >> 8
        );

        (messageHash, messageIndex) =
            INBOX.sendL2Message(IInbox.L2Actor(L2_VERIFIER, L2_VERSION), content, secretHash);
        emit RootsAnchored(certRoot, circuitRoot, messageHash, messageIndex);
    }
}
