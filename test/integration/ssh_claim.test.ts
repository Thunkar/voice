/**
 * SSH-key ownership claim: the user signs "Voice binds 0x<aztec account>" with
 * `ssh-keygen -Y sign -n voice` (a real SSHSIG) using their `ecdsa-sha2-nistp256`
 * key, and the SshVerifier rebuilds the exact SSHSIG blob (H = sha512(message))
 * and checks the P-256 signature + recomputes the fingerprint in-circuit.
 * Self-sovereign — no third party, no inner proof. `unique_id = fingerprint`, so
 * one SSH key backs one pseudonym; `claim_value` is the GitHub **username**
 * (auditable via api.github.com/users/<username>/keys, not proven here).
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

import { setupLocalNetwork, type LocalNetwork } from "../../lib/aztec-kit/testing/index.ts";
import { VoiceContract, VoiceContractArtifact } from "../../packages/contracts/artifacts/Voice.ts";
import {
  SshVerifierContract,
  SshVerifierContractArtifact,
} from "../../packages/contracts/artifacts/SshVerifier.ts";
import {
  SshEd25519VerifierContract,
  SshEd25519VerifierContractArtifact,
} from "../../packages/contracts/artifacts/SshEd25519Verifier.ts";
import {
  SshRsaVerifierContract,
  SshRsaVerifierContractArtifact,
} from "../../packages/contracts/artifacts/SshRsaVerifier.ts";
import {
  makeSshKey,
  signBinding,
  parseSshSig,
  buildSshBlob,
  buildEd25519Capsule,
  buildRsaCapsule,
  sshFingerprintField,
  cleanupSshKey,
  type SshKey,
} from "../../scripts/ssh_proof.ts";
import { stringToFields, fieldsToString } from "../../packages/contracts/lib/encoding.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be4");
const VOICE_SALT = new Fr(0x0774n);
const SSH_CLAIM_TYPE = 15n;
const SSH_REWARD = 80n;
const ED_CLAIM_TYPE = 16n;
const ED_REWARD = 80n;
const RSA_CLAIM_TYPE = 18n;
const RSA_REWARD = 80n;
const CAPSULE_SLOT = new Fr(1n);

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
let carol: AztecAddress;
let voice: VoiceContract;
let sshVerifier: SshVerifierContract;
let sshEd25519Verifier: SshEd25519VerifierContract;
let sshRsaVerifier: SshRsaVerifierContract;

/** Sign the "Voice binds <boundAccount>" message with a P-256 `key` via
 * `ssh-keygen -Y sign`, then build a capsule scoped to `scopeUser` (same as
 * boundAccount in the happy path; they differ in the account-binding test). */
function sshProof(key: SshKey, boundAccount: AztecAddress, scopeUser: AztecAddress) {
  const parsed = parseSshSig(signBinding(key, boundAccount.toString()));
  if (parsed.keyType !== "ecdsa-sha2-nistp256") throw new Error("expected a P-256 key");
  return {
    capsule: new Capsule(sshVerifier.address, CAPSULE_SLOT, buildSshBlob(parsed), scopeUser),
    fingerprint: sshFingerprintField(parsed.pubkeyWire),
  };
}

/** Same, for an ssh-ed25519 `key` → the SshEd25519Verifier capsule (13 fields). */
function ed25519Proof(key: SshKey, boundAccount: AztecAddress, scopeUser: AztecAddress) {
  const parsed = parseSshSig(signBinding(key, boundAccount.toString()));
  if (parsed.keyType !== "ssh-ed25519") throw new Error("expected an ed25519 key");
  return {
    capsule: new Capsule(
      sshEd25519Verifier.address,
      CAPSULE_SLOT,
      buildEd25519Capsule(parsed),
      scopeUser,
    ),
    fingerprint: sshFingerprintField(parsed.pubkeyWire),
  };
}

/** Same, for an ssh-rsa (3072-bit) `key` → the SshRsaVerifier capsule (78 fields). */
function rsaProof(key: SshKey, boundAccount: AztecAddress, scopeUser: AztecAddress) {
  const parsed = parseSshSig(signBinding(key, boundAccount.toString()));
  if (parsed.keyType !== "ssh-rsa") throw new Error("expected an rsa key");
  return {
    capsule: new Capsule(sshRsaVerifier.address, CAPSULE_SLOT, buildRsaCapsule(parsed), scopeUser),
    fingerprint: sshFingerprintField(parsed.pubkeyWire),
  };
}

/** GitHub username -> the single-Field claim value the badge stores. */
const usernameField = (u: string) => stringToFields(u, 1)[0];

function claimOpts(user: AztecAddress, capsule: Capsule, verifier: AztecAddress = sshVerifier.address) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address, verifier],
    capsules: [capsule],
  };
}

function sponsoredOpts(user: AztecAddress) {
  return {
    from: NO_FROM as typeof NO_FROM,
    sendMessagesAs: user,
    additionalScopes: [user, voice.address],
  };
}

async function balanceOf(user: AztecAddress): Promise<bigint> {
  const { result } = await voice.methods.get_balance(user).simulate({ from: user });
  return BigInt(result.toString());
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

  const deploySsh = SshVerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x0775n),
  });
  await wallet.registerContract(await deploySsh.getInstance(), SshVerifierContractArtifact);
  ({ contract: sshVerifier } = await deploySsh.send({ from: admin }));
  await voice.methods.set_verifier(SSH_CLAIM_TYPE, sshVerifier.address, SSH_REWARD).send({ from: admin });

  const deployEd = SshEd25519VerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x0776n),
  });
  await wallet.registerContract(await deployEd.getInstance(), SshEd25519VerifierContractArtifact);
  ({ contract: sshEd25519Verifier } = await deployEd.send({ from: admin }));
  await voice.methods
    .set_verifier(ED_CLAIM_TYPE, sshEd25519Verifier.address, ED_REWARD)
    .send({ from: admin });

  const deployRsa = SshRsaVerifierContract.deploy(wallet, {
    deployer: admin,
    salt: new Fr(0x0777n),
  });
  await wallet.registerContract(await deployRsa.getInstance(), SshRsaVerifierContractArtifact);
  ({ contract: sshRsaVerifier } = await deployRsa.send({ from: admin }));
  await voice.methods
    .set_verifier(RSA_CLAIM_TYPE, sshRsaVerifier.address, RSA_REWARD)
    .send({ from: admin });

  for (const who of ["bob", "carol"] as const) {
    const secret = Fr.random();
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.random(),
      deriveMasterMessageSigningSecretKey(secret),
    );
    if (who === "bob") bob = account.address;
    else carol = account.address;
  }
  await voice.methods.register(bob, [new Fr(0x626f62n), new Fr(0n)]).send(sponsoredOpts(bob));
  await voice.methods
    .register(carol, [new Fr(0x6361726f6cn), new Fr(0n)])
    .send(sponsoredOpts(carol));
}, 600_000);

afterAll(async () => {
  await network?.stop();
});

describe("SSH-key ownership claim (ecdsa-sha2-nistp256 SSHSIG, in-circuit)", () => {
  const bobKey = makeSshKey();
  const extraKeys: SshKey[] = [];
  const freshKey = () => {
    const k = makeSshKey();
    extraKeys.push(k);
    return k;
  };

  afterAll(() => {
    cleanupSshKey(bobKey);
    extraKeys.forEach(cleanupSshKey);
  });

  it("a real ssh-keygen -Y sign signature attaches the username badge and mints the reward", async () => {
    const { capsule } = sshProof(bobKey, bob, bob);
    const before = await balanceOf(bob);

    await voice.methods
      .claim(bob, SSH_CLAIM_TYPE, usernameField("octocat"), 0n)
      .send(claimOpts(bob, capsule));

    expect(await balanceOf(bob)).toBe(before + SSH_REWARD);
    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, SSH_CLAIM_TYPE)
      .simulate({ from: bob });
    // The badge stores the GitHub username, not the fingerprint.
    expect(fieldsToString([BigInt(attached.toString())])).toBe("octocat");
  });

  it("the same SSH key cannot back a second pseudonym", async () => {
    // carol signs HER binding, but with bob's key → same fingerprint nullifier.
    const { capsule } = sshProof(bobKey, carol, carol);
    await expect(
      voice.methods
        .claim(carol, SSH_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("a signature bound to someone else's account is rejected", async () => {
    // signed "Voice binds <bob>" but scoped + claimed by carol → the circuit
    // rebuilds carol's message, so the P-256 signature no longer verifies.
    const { capsule } = sshProof(freshKey(), bob, carol);
    await expect(
      voice.methods
        .claim(carol, SSH_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(claimOpts(carol, capsule)),
    ).rejects.toThrow(/Invalid signature/i);
  });
});

describe("SSH-key ownership claim (ssh-ed25519 SSHSIG, in-circuit)", () => {
  const bobKey = makeSshKey("ed25519");
  const extraKeys: SshKey[] = [];
  const freshKey = () => {
    const k = makeSshKey("ed25519");
    extraKeys.push(k);
    return k;
  };

  afterAll(() => {
    cleanupSshKey(bobKey);
    extraKeys.forEach(cleanupSshKey);
  });

  const opts = (user: AztecAddress, capsule: Capsule) =>
    claimOpts(user, capsule, sshEd25519Verifier.address);

  it("a real ssh-keygen -Y sign ed25519 signature attaches the username badge and mints the reward", async () => {
    const { capsule } = ed25519Proof(bobKey, bob, bob);
    const before = await balanceOf(bob);

    await voice.methods
      .claim(bob, ED_CLAIM_TYPE, usernameField("torvalds"), 0n)
      .send(opts(bob, capsule));

    expect(await balanceOf(bob)).toBe(before + ED_REWARD);
    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, ED_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(fieldsToString([BigInt(attached.toString())])).toBe("torvalds");
  }, 600_000);

  it("the same ed25519 key cannot back a second pseudonym", async () => {
    const { capsule } = ed25519Proof(bobKey, carol, carol);
    await expect(
      voice.methods
        .claim(carol, ED_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(opts(carol, capsule)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  }, 600_000);

  it("an ed25519 signature bound to someone else's account is rejected", async () => {
    const { capsule } = ed25519Proof(freshKey(), bob, carol);
    await expect(
      voice.methods
        .claim(carol, ED_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(opts(carol, capsule)),
    ).rejects.toThrow(/Invalid signature/i);
  }, 600_000);
});

describe("SSH-key ownership claim (ssh-rsa 3072 SSHSIG, in-circuit)", () => {
  const bobKey = makeSshKey("rsa");
  const extraKeys: SshKey[] = [];
  const freshKey = () => {
    const k = makeSshKey("rsa");
    extraKeys.push(k);
    return k;
  };

  afterAll(() => {
    cleanupSshKey(bobKey);
    extraKeys.forEach(cleanupSshKey);
  });

  const opts = (user: AztecAddress, capsule: Capsule) =>
    claimOpts(user, capsule, sshRsaVerifier.address);

  it("a real ssh-keygen -Y sign rsa signature attaches the username badge and mints the reward", async () => {
    const { capsule } = rsaProof(bobKey, bob, bob);
    const before = await balanceOf(bob);

    await voice.methods
      .claim(bob, RSA_CLAIM_TYPE, usernameField("thunkar"), 0n)
      .send(opts(bob, capsule));

    expect(await balanceOf(bob)).toBe(before + RSA_REWARD);
    const { result: pid } = await voice.methods.get_pseudonym_id(bob).simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pid, RSA_CLAIM_TYPE)
      .simulate({ from: bob });
    expect(fieldsToString([BigInt(attached.toString())])).toBe("thunkar");
  }, 600_000);

  it("the same rsa key cannot back a second pseudonym", async () => {
    const { capsule } = rsaProof(bobKey, carol, carol);
    await expect(
      voice.methods
        .claim(carol, RSA_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(opts(carol, capsule)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  }, 600_000);

  it("an rsa signature bound to someone else's account is rejected", async () => {
    // noir_rsa's PKCS#1 comparison hard-asserts (rather than returning false), so
    // a wrong-account digest fails inside the library — still a rejected tx.
    const { capsule } = rsaProof(freshKey(), bob, carol);
    await expect(
      voice.methods
        .claim(carol, RSA_CLAIM_TYPE, usernameField("carol"), 0n)
        .send(opts(carol, capsule)),
    ).rejects.toThrow(/padded_sha512_hash|Cannot satisfy constraint|Invalid signature/i);
  }, 600_000);
});
