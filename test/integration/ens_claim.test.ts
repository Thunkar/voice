/**
 * ENS ownership claim: a two-level MPT proof (account proof of the ENS
 * registry -> its storage root; storage proof that records[namehash].owner ==
 * the signer) verified inside a private function, against a trustlessly
 * anchored L1 state root (VoiceAnchor blockhash -> L1->L2 message -> header
 * proof; no admin attestation). Registry is mocked on anvil via setStorageAt;
 * the namehash is recomputed in-circuit from the label.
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
  fetchEnsProof,
  buildEnsProof,
  fetchHeaderRlp,
  headerCapsuleFields,
  nodeCapsules,
  ACCOUNT_NODE_SEP,
  STORAGE_NODE_SEP,
} from "../../scripts/eth_state_proof.ts";
import { deployAndBindAnchor, anchorAndRelay, l1Rpc } from "./eth_anchor_helper.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x076dn);
const ENS_CLAIM_TYPE = 8n;
const ENS_REWARD = 120n;
const ENS_ACCOUNT_SLOT = new Fr(2n);
const ENS_STORAGE_SLOT = new Fr(3n);
const HEADER_CAPSULE_SLOT = new Fr(4n);
const MOCK_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as const; // any addr; ctor pins it
const ENS_NAME = "voicetest.eth";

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
let anchorAddress: `0x${string}`;
// The block the ENS record's proof roots at, anchored once in beforeAll.
let ensAnchorBlock: bigint;

function hexToFields(hex: string): Fr[] {
  const clean = hex.replace(/^0x/, "");
  const out: Fr[] = [];
  for (let i = 0; i < clean.length; i += 2) out.push(new Fr(BigInt("0x" + clean.slice(i, i + 2))));
  return out;
}

function packLabel(name: string): bigint {
  const label = name.replace(/\.eth$/, "");
  let v = 0n;
  for (const b of new TextEncoder().encode(label)) v = v * 256n + BigInt(b);
  return v;
}

/** Build the ENS claim capsules against the anchored block (record already
 *  planted). Both tests prove the SAME record, so the anchoring is shared. */
async function buildEnsCapsule(user: AztecAddress) {
  const ethAccount = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`);
  const message = `Voice binds ${user.toString()}`;
  const signature = await ethAccount.signMessage({ message });
  const publicKey = await recoverPublicKey({ hash: hashMessage(message), signature });
  const ens = await buildEnsProof(network.l1RpcUrl, MOCK_REGISTRY, ENS_NAME, {
    blockNumber: ensAnchorBlock,
  });
  const header = await fetchHeaderRlp(network.l1RpcUrl, ens.anchorBlockNumber);
  const storageBlob = [
    ...hexToFields(publicKey.slice(4, 68)),
    ...hexToFields("0x" + publicKey.slice(68, 132)),
    ...hexToFields(signature.slice(0, 130)),
    ...ens.storageFields,
  ];
  return {
    ens,
    capsules: [
      new Capsule(verifier.address, ENS_ACCOUNT_SLOT, ens.accountFields, user),
      new Capsule(verifier.address, ENS_STORAGE_SLOT, storageBlob, user),
      new Capsule(verifier.address, HEADER_CAPSULE_SLOT, headerCapsuleFields(header.header), user),
      ...(await nodeCapsules(verifier.address, user, ACCOUNT_NODE_SEP, ens.accountNodes)),
      ...(await nodeCapsules(verifier.address, user, STORAGE_NODE_SEP, ens.storageNodes)),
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

  const registryField = new Fr(BigInt(MOCK_REGISTRY));
  // ctor: (admin, ens_registry, sale_hook, sale_slot) — sale unused here.
  const deployVerifier = EthStateVerifierContract.deploy(
    wallet,
    admin,
    registryField,
    new Fr(0),
    new Fr(0),
    { deployer: admin, salt: new Fr(0x076en) },
  );
  await wallet.registerContract(await deployVerifier.getInstance(), EthStateVerifierContractArtifact);
  ({ contract: verifier } = await deployVerifier.send({ from: admin }));
  await voice.methods.set_verifier(ENS_CLAIM_TYPE, verifier.address, ENS_REWARD).send({ from: admin });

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

  // Trustless anchor: bind VoiceAnchor, plant the ENS record, then anchor the
  // block its proof roots at so every test proves against a real anchored header.
  anchorAddress = await deployAndBindAnchor({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    verifier,
    admin,
  });
  const funder = privateKeyToAccount(LOCAL_L1_FUNDER_KEY as `0x${string}`).address;
  await fetchEnsProof(network.l1RpcUrl, MOCK_REGISTRY, ENS_NAME, funder); // plants + mines
  const rpc = l1Rpc(network.l1RpcUrl);
  await rpc("evm_mine", []);
  await rpc("evm_mine", []);
  const latest = BigInt((await rpc("eth_blockNumber", [])) as string);
  ensAnchorBlock = latest - 2n;
  const ens = await buildEnsProof(network.l1RpcUrl, MOCK_REGISTRY, ENS_NAME, {
    blockNumber: ensAnchorBlock,
  });
  await anchorAndRelay({
    node: network.node,
    l1RpcUrl: network.l1RpcUrl,
    l1ChainId: network.l1ChainId,
    anchorAddress,
    blockNumber: ens.anchorBlockNumber,
    verifier,
    admin,
    nudge: () => voice.methods.set_config(CONFIG).send({ from: admin }),
  });
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("ENS ownership claim (two-level MPT proof in a private circuit)", () => {
  it("proves ownership of a .eth name and attaches the packed label", async () => {
    const { capsules } = await buildEnsCapsule(bob);
    await voice.methods
      .claim(bob, ENS_CLAIM_TYPE, new Fr(packLabel(ENS_NAME)), 0n)
      .send(claimOpts(bob, capsules));

    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, ENS_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(packLabel(ENS_NAME));
  }, 300_000);

  it("rejects a claim_value that is not the proven label", async () => {
    const { capsules } = await buildEnsCapsule(bob);
    await expect(
      voice.methods
        .claim(bob, ENS_CLAIM_TYPE, new Fr(packLabel("someoneelse.eth")), 0n)
        .send(claimOpts(bob, capsules)),
    ).rejects.toThrow(/Claim value is not the proven ENS label/i);
  }, 120_000);
});
