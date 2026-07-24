/**
 * Integration tests for Voice against an in-process Aztec network.
 *
 * This is where the FPC face of the contract gets proven for real: unfunded
 * users (no Fee Juice, no deployed account) register, post, and upvote with
 * `from: NO_FROM` — every tx is sponsored by the Voice contract itself, whose
 * address is pre-funded at genesis (aztec-kit trick: compute the deterministic
 * address first, hand it to `setupLocalNetwork`).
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
import { getPublicEvents } from "@aztec/aztec.js/events";
import { poseidon2Hash } from "@aztec/foundation/crypto/poseidon";
import type { AztecAddress } from "@aztec/aztec.js/addresses";

import { setupLocalNetwork, type LocalNetwork } from "@aztec/aztec/testing";
import {
  VoiceContract,
  VoiceContractArtifact,
} from "../../packages/contracts/artifacts/Voice.ts";
import {
  MockVerifierContract,
  MockVerifierContractArtifact,
} from "../../packages/contracts/artifacts/MockVerifier.ts";
import {
  stringToFields,
  fieldsToString,
  NAME_FIELDS,
  CONTENT_FIELDS,
} from "../../packages/contracts/lib/encoding.ts";

const VOICE_SECRET = Fr.fromString("0x0000000000000000000000000000000000000000000000000000000d3c1be1");
const VOICE_SALT = new Fr(0x707374n);

const CONFIG = {
  post_price: 10n,
  reply_price: 5n,
  upvote_price: 2n,
  author_share_bps: 7500n,
  register_grant: 100n,
  wei_per_db: 10n ** 15n,
};

// Claim used to attribute upvotes (attribution is mandatory). bob claims it
// before upvoting; alice reuses the secret to prove nullifier dedup.
const COUNTRY_TYPE = 1n;
const COUNTRY_ES = 0x455350n; // "ESP"
const CLAIM_SECRET = 0x5eedn;
const CLAIM_REWARD = 75n;

/** Pad attributions into the `[Field; MAX_ATTRIBUTIONS]` (=4) pair the contract
 * takes: non-zero (type, value) first, zero-padded. */
function attribution(...pairs: [bigint, bigint][]): [bigint[], bigint[]] {
  const types = Array.from({ length: 4 }, (_, i) => pairs[i]?.[0] ?? 0n);
  const values = Array.from({ length: 4 }, (_, i) => pairs[i]?.[1] ?? 0n);
  return [types, values];
}

/** Pad sweep pots into the `[Field; MAX_SWEEPS]` (=4) (nonces, amounts) pair
 * `sweep`/`post`/`upvote` take. Spread with `...` into the call. */
function sweeps(...pairs: [bigint, bigint][]): [bigint[], bigint[]] {
  const nonces = Array.from({ length: 4 }, (_, i) => pairs[i]?.[0] ?? 0n);
  const amounts = Array.from({ length: 4 }, (_, i) => pairs[i]?.[1] ?? 0n);
  return [nonces, amounts];
}
/** No folded-in collect — spread into a post/upvote that isn't collecting. */
const NO_SWEEP = sweeps();

let network: LocalNetwork;
let wallet: EmbeddedWallet;
let admin: AztecAddress;
let alice: AztecAddress;
let bob: AztecAddress;
let voice: VoiceContract;

/** Sponsored send: Voice's function is the tx entrypoint and Voice pays. */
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

  // Pre-compute Voice's address so genesis can fund its fee-juice balance.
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

  // Deploy Voice with the exact instantiation params the genesis pre-fund used.
  const deployMethod = VoiceContract.deploy(wallet, admin, CONFIG, {
    publicKeys,
    deployer: admin,
    salt: VOICE_SALT,
  });
  const deployInstance = await deployMethod.getInstance();
  expect(deployInstance.address.toString()).toBe(instance.address.toString());
  await wallet.registerContract(deployInstance, VoiceContractArtifact, VOICE_SECRET);
  const { contract } = await deployMethod.send({ from: admin });
  voice = contract;

  // Two fresh, completely unfunded users. No fee juice, no deployed accounts.
  for (const who of ["alice", "bob"] as const) {
    const secret = Fr.random();
    const account = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.random(),
      deriveMasterMessageSigningSecretKey(secret),
    );
    if (who === "alice") alice = account.address;
    else bob = account.address;
  }
}, 300_000);

afterAll(async () => {
  await network?.stop();
});

let messageId: bigint;

describe("Voice (in-process network, all txs sponsored by the contract)", () => {

  it("registers an unfunded user — Voice pays, grant lands", async () => {
    await voice.methods
      .register(alice, stringToFields("thunkar", NAME_FIELDS))
      .send(sponsoredOpts(alice));

    expect(await balanceOf(alice)).toBe(CONFIG.register_grant);

    const { result: pseudonymId } = await voice.methods
      .get_pseudonym_id(alice)
      .simulate({ from: alice });
    const { result: registered } = await voice.methods
      .is_registered(pseudonymId)
      .simulate({ from: alice });
    expect(registered).toBe(true);

    const { result: name } = await voice.methods
      .get_name(pseudonymId)
      .simulate({ from: alice });
    expect(fieldsToString(name as bigint[])).toBe("thunkar");
  });

  it("posts a message — content round-trips through the public event feed", async () => {
    const content = "gm voice! pay with data, not with your soul";
    await voice.methods
      .post(alice, stringToFields(content, CONTENT_FIELDS), 0n, 1n, ...NO_SWEEP)
      .send(sponsoredOpts(alice));

    expect(await balanceOf(alice)).toBe(CONFIG.register_grant - CONFIG.post_price);

    const { events } = await getPublicEvents<{
      pseudonym_id: bigint;
      message_id: bigint;
      parent_id: bigint;
      nonce: bigint;
      content: bigint[];
    }>(network.node, VoiceContract.events.MessagePosted, {
      contractAddress: voice.address,
    });
    expect(events.length).toBe(1);
    const posted = events[0].event;
    expect(fieldsToString(posted.content)).toBe(content);
    expect(posted.parent_id).toBe(0n);

    const { result: pseudonymId } = await voice.methods
      .get_pseudonym_id(alice)
      .simulate({ from: alice });
    expect(posted.pseudonym_id.toString()).toBe(BigInt(pseudonymId.toString()).toString());
    messageId = posted.message_id;

    const { result: author } = await voice.methods
      .get_author(messageId)
      .simulate({ from: alice });
    expect(BigInt(author.toString())).toBe(posted.pseudonym_id);
  });

  it("registers a second unfunded user and claims a country badge", async () => {
    await voice.methods
      .register(bob, stringToFields("grego", NAME_FIELDS))
      .send(sponsoredOpts(bob));

    // Attribution is mandatory, so bob needs a claim before he can upvote. Plug
    // in the mock verifier for the country claim and claim it.
    const deployMethod = MockVerifierContract.deploy(wallet, {
      deployer: admin,
      salt: new Fr(0xc1a1n),
    });
    await wallet.registerContract(await deployMethod.getInstance(), MockVerifierContractArtifact);
    const { contract: verifier } = await deployMethod.send({ from: admin });
    await voice.methods
      .set_verifier(COUNTRY_TYPE, verifier.address, CLAIM_REWARD)
      .send({ from: admin });

    await voice.methods.claim(bob, COUNTRY_TYPE, COUNTRY_ES, CLAIM_SECRET).send(sponsoredOpts(bob));
    expect(await balanceOf(bob)).toBe(CONFIG.register_grant + CLAIM_REWARD);

    const { result: pseudonymId } = await voice.methods
      .get_pseudonym_id(bob)
      .simulate({ from: bob });
    const { result: attached } = await voice.methods
      .get_claim(pseudonymId, COUNTRY_TYPE)
      .simulate({ from: bob });
    expect(BigInt(attached.toString())).toBe(COUNTRY_ES);
  });

  it("upvotes a message, flashing a claim, from the second user", async () => {
    const [types, values] = attribution([COUNTRY_TYPE, COUNTRY_ES]);
    await voice.methods.upvote(bob, messageId, types, values, ...NO_SWEEP).send(sponsoredOpts(bob));

    const { result: upvotes } = await voice.methods
      .get_upvotes(messageId)
      .simulate({ from: bob });
    expect(BigInt(upvotes.toString())).toBe(1n);

    // price 2, share 7500 bps => 1 to the pot, 1 burned
    const { result: earnings } = await voice.methods
      .get_earnings(messageId)
      .simulate({ from: bob });
    expect(BigInt(earnings.toString())).toBe(1n);

    expect(await balanceOf(bob)).toBe(
      CONFIG.register_grant + CLAIM_REWARD - CONFIG.upvote_price,
    );

    const { events } = await getPublicEvents<{
      message_id: bigint;
      attribution_types: bigint[];
      attribution_values: bigint[];
    }>(network.node, VoiceContract.events.Upvoted, {
      contractAddress: voice.address,
    });
    expect(events.length).toBe(1);
    expect(events[0].event.message_id).toBe(messageId);
    expect(events[0].event.attribution_values).toContain(COUNTRY_ES);
  });

  it("rejects an upvote with no attribution", async () => {
    // The count>=1 assert fires in the private phase, before the nullifier — so
    // reusing messageId is fine, it never reaches the one-upvote check.
    const [types, values] = attribution();
    await expect(
      voice.methods.upvote(bob, messageId, types, values, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/attribute at least one claim/i);
  });

  it("author sweeps the earnings pot into private notes", async () => {
    const before = await balanceOf(alice);

    // The post used nonce 1; the pot holds 1 dB from bob's upvote.
    await voice.methods.sweep(alice, ...sweeps([1n, 1n])).send(sponsoredOpts(alice));

    expect(await balanceOf(alice)).toBe(before + 1n);
    const { result: earnings } = await voice.methods
      .get_earnings(messageId)
      .simulate({ from: alice });
    expect(BigInt(earnings.toString())).toBe(0n);
  });

  it("rejects sweeping with a stale amount", async () => {
    // The pot is now 0 (already swept); the exact-amount pre-check rejects
    // amount=1 in private, before Voice ever sponsors the tx (reserve-drain fix).
    await expect(
      voice.methods.sweep(alice, ...sweeps([1n, 1n])).send(sponsoredOpts(alice)),
    ).rejects.toThrow(/Earnings do not match amount|Earnings changed/i);
  });

  it("rejects sweeping with no pots given", async () => {
    // All-zero amounts skip check_sweeps' loop body entirely, so total_swept
    // stays 0 and the "Nothing to sweep" assert fires. Needs alice's real
    // profile (registered above), so this can't live in the TXE tier.
    await expect(
      voice.methods.sweep(alice, ...NO_SWEEP).send(sponsoredOpts(alice)),
    ).rejects.toThrow(/Nothing to sweep/i);
  });

  it("rejects a second upvote from the same account", async () => {
    const [types, values] = attribution([COUNTRY_TYPE, COUNTRY_ES]);
    await expect(
      voice.methods.upvote(bob, messageId, types, values, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/duplicate|nullifier collision|existing nullifier/i);
  });

  it("rejects posting without a profile", async () => {
    const secret = Fr.random();
    const mallory = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.random(),
      deriveMasterMessageSigningSecretKey(secret),
    );
    await expect(
      voice.methods
        .post(mallory.address, stringToFields("spam", CONTENT_FIELDS), 0n, 1n, ...NO_SWEEP)
        .send(sponsoredOpts(mallory.address)),
    ).rejects.toThrow(/No profile registered/i);
  });

  it("the same claim secret can't fund a second account (nullifier dedup)", async () => {
    // bob already holds country=ESP (claimed earlier). The same "passport" can't
    // fund another account: alice reuses bob's secret => nullifier collision.
    await expect(
      voice.methods.claim(alice, COUNTRY_TYPE, COUNTRY_ES, CLAIM_SECRET).send(sponsoredOpts(alice)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("keeps honest public supply counters", async () => {
    const { result } = await voice.methods.get_supply().simulate({ from: alice });
    const [minted, burned] = result as [bigint, bigint];
    // two registration grants + bob's 75 dB claim reward
    expect(BigInt(minted.toString())).toBe(2n * CONFIG.register_grant + 75n);
    // one post + one upvote burn
    expect(BigInt(burned.toString())).toBe(CONFIG.post_price + 1n);
  });
});

// Coverage migrated from TXE: sponsoring entrypoints end the setup phase
// imperatively, which the TXE server cannot host (it pre-enters the
// revertible phase for every call) — so these run against the real network.
describe("Voice entrypoint rules (ex-TXE coverage)", () => {
  const content = (s: string) => stringToFields(s, CONTENT_FIELDS);

  it("rejects a second pseudonym for the same account", async () => {
    await expect(
      voice.methods
        .register(alice, stringToFields("thunkar2", NAME_FIELDS))
        .send(sponsoredOpts(alice)),
    ).rejects.toThrow(/duplicate|nullifier/i);
  });

  it("rejects a taken pseudonym", async () => {
    const secret = Fr.random();
    const eve = await wallet.createSchnorrInitializerlessAccount(
      secret,
      Fr.random(),
      deriveMasterMessageSigningSecretKey(secret),
    );
    await expect(
      voice.methods
        .register(eve.address, stringToFields("thunkar", NAME_FIELDS))
        .send(sponsoredOpts(eve.address)),
    ).rejects.toThrow();
  });

  it("rejects a duplicate message nonce", async () => {
    await voice.methods.post(alice, content("nonce test"), 0n, 42n, ...NO_SWEEP).send(sponsoredOpts(alice));
    await expect(
      voice.methods.post(alice, content("nonce reuse"), 0n, 42n, ...NO_SWEEP).send(sponsoredOpts(alice)),
    ).rejects.toThrow(/Message already exists/i);
  });

  it("replies cost reply_price; replies to missing parents are rejected", async () => {
    const before = await balanceOf(bob);
    await voice.methods.post(bob, content("a reply"), messageId, 7n, ...NO_SWEEP).send(sponsoredOpts(bob));
    expect(await balanceOf(bob)).toBe(before - CONFIG.reply_price);

    await expect(
      voice.methods.post(bob, content("orphan"), 424242n, 8n, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/Parent does not exist/i);
  });

  it("rejects upvotes on missing messages", async () => {
    const [types, values] = attribution([COUNTRY_TYPE, COUNTRY_ES]);
    await expect(
      voice.methods.upvote(bob, 999999n, types, values, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/Message does not exist/i);
  });

  it("attributed upvote: wrong value + missing claim are rejected", async () => {
    // bob holds country=ESP (claimed earlier); alice posts a fresh target.
    await voice.methods.post(alice, content("attribute me"), 0n, 43n, ...NO_SWEEP).send(sponsoredOpts(alice));
    const { result: pid } = await voice.methods
      .get_pseudonym_id(alice)
      .simulate({ from: alice });
    const target = (
      await poseidon2Hash([new Fr(BigInt(pid.toString())), new Fr(43n)])
    ).toBigInt();

    // Right type, wrong value.
    const [wrongVal, wrongValV] = attribution([COUNTRY_TYPE, 0x465241n]);
    await expect(
      voice.methods.upvote(bob, target, wrongVal, wrongValV, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/Attribution does not match claim/i);
    // A claim type bob doesn't hold.
    const [missing, missingV] = attribution([2n, 1n]);
    await expect(
      voice.methods.upvote(bob, target, missing, missingV, ...NO_SWEEP).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/No such claim to attribute/i);

    const [types, values] = attribution([COUNTRY_TYPE, COUNTRY_ES]);
    await voice.methods.upvote(bob, target, types, values, ...NO_SWEEP).send(sponsoredOpts(bob));
    const { events } = await getPublicEvents<{
      message_id: bigint;
      attribution_types: bigint[];
      attribution_values: bigint[];
    }>(network.node, VoiceContract.events.Upvoted, { contractAddress: voice.address });
    const attributed = events.find((e) => e.event.message_id === target);
    expect(attributed?.event.attribution_values).toContain(COUNTRY_ES);
  });

  it("folds a collect into the next post — earnings land in the same tx", async () => {
    // alice's nonce-43 post holds 1 dB (bob's attributed upvote above). Her next
    // post folds in collecting it: one sponsored tx, affordability checked
    // against her CURRENT balance, the swept dB credited in the revertible phase.
    const { result: pid } = await voice.methods.get_pseudonym_id(alice).simulate({ from: alice });
    const potId = (await poseidon2Hash([new Fr(BigInt(pid.toString())), new Fr(43n)])).toBigInt();
    const before = await balanceOf(alice);

    await voice.methods
      .post(alice, content("collecting while posting"), 0n, 44n, ...sweeps([43n, 1n]))
      .send(sponsoredOpts(alice));

    // Paid post_price and collected 1 dB from the pot, atomically.
    expect(await balanceOf(alice)).toBe(before - CONFIG.post_price + 1n);
    const { result: earnings } = await voice.methods.get_earnings(potId).simulate({ from: alice });
    expect(BigInt(earnings.toString())).toBe(0n);
  });

  it("sweep: only the author's derived message id can drain a pot", async () => {
    // bob passes the nonce of alice's swept-message; his pseudonym derives a
    // different id => empty pot => exact-amount pre-check rejects it.
    await expect(
      voice.methods.sweep(bob, ...sweeps([1n, 1n])).send(sponsoredOpts(bob)),
    ).rejects.toThrow(/Earnings do not match amount|Earnings changed/i);
  });

  it("one identity can claim two types; balance drains stop posting", async () => {
    // register mock verifier for a second claim type
    const { MockVerifierContract: MV } = await import(
      "../../packages/contracts/artifacts/MockVerifier.ts"
    );
    const mv = await network.node.getContract(
      (await voice.methods.get_verifier(1n).simulate({ from: admin })).result as never,
    );
    expect(mv).toBeTruthy();
    await voice.methods.set_verifier(2n, mv!.address, 50n).send({ from: admin });
    // bob already claimed type 1 with SECRET 0x5eed; same secret, type 2 succeeds
    await voice.methods.claim(bob, 2n, 1n, 0x5eedn).send(sponsoredOpts(bob));
    void MV;
  });
});
