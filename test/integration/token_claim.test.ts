/**
 * ERC-20 balance / ERC-721 holder claims: a two-level MPT proof (account proof
 * of the token contract -> its storage root; storage proof that
 * balanceOf[signer] >= threshold) verified in a private circuit against an
 * admin-attested L1 state root. The mock token's balances are planted on anvil
 * via setStorageAt. ERC-721 mandates balanceOf too, so "owns >= 1 NFT" is the
 * same proof with threshold 1 — one code path, two claim types (badge only).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EmbeddedWallet } from "@aztec/wallets/embedded";
import { Fr } from "@aztec/aztec.js/fields";
import { NO_FROM } from "@aztec/aztec.js/account";
import { getInitialTestAccountsData } from "@aztec/accounts/testing";
import { createFundedInitializerlessAccounts } from "@aztec/wallets/testing";
import { deriveMasterMessageSigningSecretKey } from "@aztec/stdlib/keys";
import { deriveKeys } from "@aztec/aztec.js/keys";
import { getContractInstanceFromInstantiationParams } from "@aztec/stdlib/contract";
import { Capsule } from "@aztec/stdlib/tx";
import type { AztecAddress } from "@aztec/aztec.js/addresses";
import { privateKeyToAccount } from "viem/accounts";
import { hashMessage, recoverPublicKey } from "viem";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import { LOCAL_L1_FUNDER_KEY } from "../../scripts/networks.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  EthStateVerifierContract,
  EthStateVerifierContractArtifact,
} from "../../packages/contracts/artifacts/EthStateVerifier.ts";
import {
  fetchTokenBalanceProof,
  nodeCapsules,
  ACCOUNT_NODE_SEP,
  STORAGE_NODE_SEP,
} from "../../scripts/eth_state_proof.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be3");
const VOICE_SALT = new Fr(0x0772n);
const TOKEN_CLAIM_TYPE = 13n;
const TOKEN_REWARD = 90n;
const NFT_CLAIM_TYPE = 14n;
const NFT_REWARD = 110n;
const TOKEN_ACCOUNT_SLOT = new Fr(1n);
const TOKEN_STORAGE_SLOT = new Fr(5n);
const DUMMY_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as const;
// Any 20-byte addresses; the ctor doesn't pin these — the account proof binds them.
const MOCK_ERC20 = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const; // USDC-shaped
const MOCK_NFT = "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D" as const; // BAYC-shaped
const BALANCES_SLOT = 2n; // arbitrary for the mock

const CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 100n,
  wei_per_db: 10n ** 15n,
};

let network: LocalNetwork;
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let bob: AztecAddress;
let voice: VoiceContract;
let verifier: EthStateVerifierContract;

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  return out;
}

async function buildTokenCapsule(
  user: AztecAddress,
  token: `0x${string}`,
  amount: bigint,
  threshold: bigint,
) {
  const ethAccount = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`);
  const message = `Voice binds ${user.toString()}`;
  const signature = await ethAccount.signMessage({ message });
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
  const tok = await fetchTokenBalanceProof(
    network.l1RpcUrl,
    token,
    ethAccount.address,
    BALANCES_SLOT,
    amount,
    threshold,
  );
  const accountBlob = [
    ...hexToFields(publicKey.slice(4, 68)),
    ...hexToFields("0x" + publicKey.slice(68, 132)),
    ...hexToFields(signature.slice(0, 130)),
    ...tok.accountFields,
  ];
  return {
    tok,
    capsules: [
      new Capsule(verifier.address, TOKEN_ACCOUNT_SLOT, accountBlob, user),
      new Capsule(verifier.address, TOKEN_STORAGE_SLOT, tok.storageFields, user),
      ...(await nodeCapsules(verifier.address, user, ACCOUNT_NODE_SEP, tok.accountNodes)),
      ...(await nodeCapsules(verifier.address, user, STORAGE_NODE_SEP, tok.storageNodes)),
    ],
  };
}

function claimOpts(user: AztecAddress, capsules: Capsule[]) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, verifier.address],
    capsules,
  };
}

const packAddress = (addr: `0x${string}`) => new Fr(BigInt(addr));

beforeAll(async () => {
  const [testAccount] = await getInitialTestAccountsData();
  admin = testAccount.address;

  const { publicKeys } = await deriveKeys(VOICE_SECRET);
  const instance = await getContractInstanceFromInstantiationParams(VoiceContractArtifact, {
    constructorArgs: [admin, CONFIG],
    salt: VOICE_SALT,
    publicKeys,
    deployer: admin,
  });

  network = await setupLocalNetwork({ fundedAddresses: [admin, instance.address] });
  wallet = await EmbeddedWallet.create(network.node, { ephemeral: true });
  await createFundedInitializerlessAccounts(wallet, [testAccount]);

  const deployVoice = VoiceContract.deploy(wallet, admin, CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  await wallet.registerContract(await deployVoice.getInstance(), VoiceContractArtifact, VOICE_SECRET);
  ({ contract: voice } = await deployVoice.send({ from: admin }));

  const deployVerifier = EthStateVerifierContract.deploy(wallet, admin, new Fr(BigInt(DUMMY_REGISTRY)), {
    deployer: admin,
    salt: new Fr(0x0773n),
  });
  await wallet.registerContract(await deployVerifier.getInstance(), EthStateVerifierContractArtifact);
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  // One verifier instance backs both token claim types.
  await voice.methods.set_verifier(TOKEN_CLAIM_TYPE, verifier.address, TOKEN_REWARD).send({ from: admin });
  await voice.methods.set_verifier(NFT_CLAIM_TYPE, verifier.address, NFT_REWARD).send({ from: admin });

  const secret = Fr.random();
  const account = await wallet.createSchnorrInitializerlessAccount(
    secret,
    Fr.random(),
    deriveMasterMessageSigningSecretKey(secret),
  );
  bob = account.address;
  await voice.methods.register(bob, [new Fr(0x626f62n), new Fr(0n)]).send({
    from: NO_FROM,
    sendMessagesAs: bob,
    additionalScopes: [bob, voice.address],
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("ERC-20 / ERC-721 token-balance claims (MPT storage proof)", () => {
  it("rejects a balance below the claimed threshold", async () => {
    // Planted 100, claim >= 1000: the storage proof is valid but the assert
    // fails, so the claim tx never exists.
    const { tok, capsules } = await buildTokenCapsule(bob, MOCK_ERC20, 100n, 1000n);
    await verifier.methods.attest_state_root(tok.stateRoot).send({ from: admin });
    await expect(
      voice.methods
        .claim(bob, TOKEN_CLAIM_TYPE, packAddress(MOCK_ERC20), 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Balance below claimed threshold/i);
  });

  it("attaches an ERC-20 token badge for a sufficient balance", async () => {
    const { tok, capsules } = await buildTokenCapsule(bob, MOCK_ERC20, 5000n, 1000n);
    await verifier.methods.attest_state_root(tok.stateRoot).send({ from: admin });
    await voice.methods
      .claim(bob, TOKEN_CLAIM_TYPE, packAddress(MOCK_ERC20), 0n)
      .send(claimOpts(bob, capsules));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, TOKEN_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(BigInt(MOCK_ERC20));
  });

  it("attaches an ERC-721 collection badge (balanceOf >= 1)", async () => {
    const { tok, capsules } = await buildTokenCapsule(bob, MOCK_NFT, 3n, 1n);
    await verifier.methods.attest_state_root(tok.stateRoot).send({ from: admin });
    await voice.methods
      .claim(bob, NFT_CLAIM_TYPE, packAddress(MOCK_NFT), 0n)
      .send(claimOpts(bob, capsules));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, NFT_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(BigInt(MOCK_NFT));
  });

  it("rejects a claim_value that is not the proven token", async () => {
    const { tok, capsules } = await buildTokenCapsule(bob, MOCK_ERC20, 5000n, 1000n);
    await verifier.methods.attest_state_root(tok.stateRoot).send({ from: admin });
    await expect(
      voice.methods
        .claim(bob, TOKEN_CLAIM_TYPE, packAddress(MOCK_NFT), 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Claim value is not the proven token/i);
  });
});
