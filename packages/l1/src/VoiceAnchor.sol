// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Aztec Inbox interface (rc.2 ABI, see the l1-artifacts InboxAbi).
interface IInbox {
    struct L2Actor {
        bytes32 actor;
        uint256 version;
    }

    function sendL2Message(L2Actor calldata recipient, bytes32 content, bytes32 secretHash)
        external
        returns (bytes32, uint256);
}

/// VoiceAnchor — the trustless L1 state anchor for Voice's EthStateVerifier.
///
/// Anyone can call `anchor(n)`: the contract reads `blockhash(n)` ON-CHAIN
/// (so the (number, hash) binding is enforced by Ethereum itself, not by any
/// caller) and posts it to the L2 verifier as an L1->L2 message. On L2,
/// `EthStateVerifier.anchor_root` consumes the message — with a public,
/// well-known secret, so relaying is permissionless too — and records the
/// blockhash. Balance/ENS proofs then open the block header against it.
///
/// `blockhash` only reaches the most recent 256 blocks, so anchors must be
/// posted within ~51 minutes of the target block. Anyone keeps the chain of
/// anchors fresh; nobody is trusted.
contract VoiceAnchor {
    IInbox public immutable INBOX;
    bytes32 public immutable L2_VERIFIER;
    uint256 public immutable L2_VERSION;

    /// keccak256("anchor_root(uint256,bytes32)")[0..4], mirrored in the L2
    /// verifier's ANCHOR_SELECTOR. Namespaces the message content.
    bytes4 private constant ANCHOR_SELECTOR = 0x2fae6973;

    event Anchored(uint256 indexed blockNumber, bytes32 blockHash, bytes32 messageHash, uint256 messageIndex);

    constructor(IInbox inbox, bytes32 l2Verifier, uint256 l2Version) {
        INBOX = inbox;
        L2_VERIFIER = l2Verifier;
        L2_VERSION = l2Version;
    }

    /// Post (blockNumber, blockhash) to L2. `secretHash` must be the hash of
    /// the well-known ANCHOR_SECRET (= 1) — computed off-chain because it is
    /// an Aztec poseidon2 hash; passing anything else only makes the message
    /// unconsumable, it can never anchor a wrong hash.
    function anchor(uint256 blockNumber, bytes32 secretHash)
        external
        returns (bytes32 blockHash, bytes32 messageHash, uint256 messageIndex)
    {
        blockHash = blockhash(blockNumber);
        require(blockHash != bytes32(0), "VoiceAnchor: blockhash unavailable");

        // Matches sha256_to_field in the L2 verifier: sha256 truncated to its
        // first 31 bytes (>> 8) so it fits a BN254 field element.
        bytes32 content = bytes32(
            uint256(sha256(abi.encodePacked(ANCHOR_SELECTOR, blockNumber, blockHash))) >> 8
        );

        (messageHash, messageIndex) =
            INBOX.sendL2Message(IInbox.L2Actor(L2_VERIFIER, L2_VERSION), content, secretHash);
        emit Anchored(blockNumber, blockHash, messageHash, messageIndex);
    }
}
