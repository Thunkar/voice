/**
 * Deploy Voice's testnet claim fixtures to Sepolia and provision a test account:
 * a TestToken (ERC-20 shape), a TestNFT (ERC-721 shape), and a MockEnsRegistry —
 * all with the storage layout EthStateVerifier's claims expect. Prints the
 * addresses + writes them to scripts/.sepolia-mocks.json (gitignored) for the
 * deploy (ens_registry) and the browser claims (token addresses) to consume.
 *
 * Prereqs: `cd packages/l1 && forge build` (so out/MockAssets.sol/*.json exist).
 * Config comes from env / .env (never the repo) — shares the L1 vars:
 *   L1_FUNDER_KEY      funded Sepolia deployer/minter key (0x…)
 *   L1_RPC_URL         Sepolia RPC (falls back to ETH_RPC_URL, then a public node)
 *   RECIPIENT          account to provision (default: the key's own address)
 *   ENS_LABEL          `<label>.eth` to plant (default: voicetest)
 *
 * Run: NETWORK=testnet node scripts/provision_sepolia.ts  (or set the vars in .env)
 */
import "./env.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createWalletClient, createPublicClient, http, namehash, parseEther, getAddress } from "viem";
import type { Abi, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

// Reuses the shared L1 vars (run with NETWORK=testnet, or set them in .env):
// L1_FUNDER_KEY funds the deploy; L1_RPC_URL / ETH_RPC_URL point at Sepolia.
const KEY = process.env.L1_FUNDER_KEY as Hex | undefined;
if (!KEY) throw new Error("L1_FUNDER_KEY must be set (funded Sepolia key) — never commit it");
const RPC =
  process.env.L1_RPC_URL ?? process.env.ETH_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const ENS_LABEL = process.env.ENS_LABEL ?? "voicetest";

const L1_OUT = join(import.meta.dirname, "..", "packages", "l1", "out", "MockAssets.sol");
function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const a = JSON.parse(readFileSync(join(L1_OUT, `${name}.json`), "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: a.abi, bytecode: a.bytecode.object };
}

async function main() {
  const account = privateKeyToAccount(KEY!);
  const recipient = getAddress((process.env.RECIPIENT as Hex) ?? account.address);
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC) });
  const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });

  console.log(`Deployer/minter: ${account.address}`);
  console.log(`Provisioning:    ${recipient}`);

  async function deploy(name: string, args: unknown[]): Promise<Hex> {
    const { abi, bytecode } = artifact(name);
    const hash = await wallet.deployContract({ abi, bytecode, args } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error(`${name} deploy produced no address`);
    console.log(`  ${name.padEnd(16)} ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }

  async function send(address: Hex, name: string, fn: string, args: unknown[]) {
    const { abi } = artifact(name);
    const { request } = await pub.simulateContract({ address, abi, functionName: fn, args, account } as never);
    const hash = await wallet.writeContract(request as never);
    await pub.waitForTransactionReceipt({ hash });
  }

  console.log("Deploying mocks…");
  const token = await deploy("TestToken", ["Voice Test Token", "VTT"]);
  const nft = await deploy("TestNFT", ["Voice Test NFT", "VNFT"]);
  const ensRegistry = await deploy("MockEnsRegistry", []);

  console.log("Provisioning the recipient…");
  await send(token, "TestToken", "mint", [recipient, parseEther("1000")]); // 1000 VTT
  await send(nft, "TestNFT", "mint", [recipient]); // 1 VNFT
  const node = namehash(`${ENS_LABEL}.eth`);
  await send(ensRegistry, "MockEnsRegistry", "setOwner", [node, recipient]);

  const out = {
    network: "sepolia",
    chainId: sepolia.id,
    recipient,
    token: { address: token, balanceOfSlot: 0, minted: "1000" },
    nft: { address: nft, balanceOfSlot: 0 },
    ens: { registry: ensRegistry, label: ENS_LABEL, name: `${ENS_LABEL}.eth`, node },
  };
  const path = join(import.meta.dirname, ".sepolia-mocks.json");
  writeFileSync(path, JSON.stringify(out, null, 2));

  console.log("\n── Provisioned ──");
  console.log(`  ERC-20  ${token}  (balanceOf slot 0, 1000 VTT)`);
  console.log(`  ERC-721 ${nft}  (balanceOf slot 0, 1 VNFT)`);
  console.log(`  ENS     ${ensRegistry}  (${ENS_LABEL}.eth → ${recipient})`);
  console.log(`  wrote ${path}`);
  console.log(`\nNext: set the testnet EthStateVerifier ens_registry ctor arg to ${ensRegistry}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
