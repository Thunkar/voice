// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Testnet-only fixtures for Voice's EthStateVerifier claims. Real Sepolia assets
// don't match the verifier cleanly (unknown balanceOf slots; `.eth` names are
// NameWrapper-owned, not owner==you), so we deploy controllable mocks whose
// storage layout is exactly what the circuit proves. Not used on mainnet.

/// ERC-20-shaped: `balanceOf` mapping at **slot 0**, open mint. The ERC-20
/// balance claim proves `balanceOf[signer] >= threshold` at a declared slot.
contract TestToken {
    mapping(address => uint256) public balanceOf; // slot 0
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;

    constructor(string memory n, string memory s) {
        name = n;
        symbol = s;
    }

    /// Open mint — anyone can fund any address (testnet faucet semantics).
    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }
}

/// ERC-721-shaped: `balanceOf` mapping at **slot 0**, open mint. The ERC-721
/// holder claim is the same balanceOf proof with threshold 1.
contract TestNFT {
    mapping(address => uint256) public balanceOf; // slot 0
    mapping(uint256 => address) public ownerOf; // slot 1
    uint256 public totalSupply; // slot 2
    string public name;
    string public symbol;

    constructor(string memory n, string memory s) {
        name = n;
        symbol = s;
    }

    function mint(address to) external returns (uint256 id) {
        id = totalSupply++;
        ownerOf[id] = to;
        balanceOf[to] += 1;
    }
}

/// Mock ENS registry matching EthStateVerifier's ENS claim: the circuit proves
/// `records[namehash(<label>.eth)] == signer` reading owner at mapping **slot 0**
/// (owner at offset 0 of the slot). Real ENS stores a {owner,resolver,ttl}
/// struct and wraps `.eth` names, so this controllable registry is what makes
/// the ENS claim testable. Deploy it, then point the verifier's `ens_registry`
/// ctor arg at this address.
contract MockEnsRegistry {
    mapping(bytes32 => address) public records; // slot 0

    function setOwner(bytes32 node, address owner) external {
        records[node] = owner;
    }
}

/// Mock zkPassport RootRegistry for local/testnet. The public `latestRoot`
/// mapping auto-generates a `latestRoot(bytes32) returns (bytes32)` getter whose
/// selector (0xc3bc16e8) matches the real RootRegistry, so RegistryAnchor reads
/// it identically. Seed it with the mock-passport fixture's certificate (id 1)
/// and circuit (id 2) roots at deploy, so the trustless anchor path works
/// end-to-end against mock ("ZKR") passports without the real Ethereum registry.
contract MockRootRegistry {
    mapping(bytes32 => bytes32) public latestRoot; // registryId => root

    function setRoot(bytes32 registryId, bytes32 root) external {
        latestRoot[registryId] = root;
    }
}
