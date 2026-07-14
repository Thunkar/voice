//! TXE unit tests for the Voice contract.
//!
//! Contract tests live in their own `lib` crate that depends on the contract
//! crate (aztec-packages#20681 pattern, mirrors aztec-private-voting).

use aztec::context::calls::PrivateCall;
use aztec::hash::hash_args;
use aztec::protocol::{
    abis::{gas::Gas, gas_fees::GasFees, gas_settings::GasSettings},
    address::AztecAddress,
    constants::{MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT, MAX_PROCESSABLE_L2_GAS},
    hash::poseidon2_hash,
    traits::{Deserialize, Empty},
};
use aztec::test::helpers::{test_environment::TestEnvironment, txe_oracles};

use voice::Voice;
use voice::Voice::Config;

/// Calls a sponsoring entrypoint the way the app does: top of stack, no `from`
/// (`maybe_msg_sender == none`), so the contract's imperative
/// `set_as_fee_payer + end_setup` runs in a real setup phase. `user` is passed
/// as an additional scope so note delivery/discovery works.
pub unconstrained fn call_sponsored<let M: u32, let N: u32, R>(
    _env: TestEnvironment,
    user: AztecAddress,
    call: PrivateCall<M, N, R>,
) -> R
where
    R: Deserialize,
{
    let gas_settings = GasSettings::new(
        Gas::new(MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT, MAX_PROCESSABLE_L2_GAS),
        Gas::new(MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT / 8, MAX_PROCESSABLE_L2_GAS / 8),
        GasFees::empty(),
        GasFees::empty(),
    );
    let serialized_return_values = txe_oracles::private_call_new_flow(
        Option::none(),
        call.target_contract,
        call.selector,
        call.args,
        hash_args(call.args),
        false,
        [user],
        [],
        gas_settings,
    );
    R::deserialize(serialized_return_values)
}

pub global ALICE_NAME: [Field; 2] = [0x616c696365, 0]; // "alice"
pub global BOB_NAME: [Field; 2] = [0x626f62, 0]; // "bob"

pub unconstrained fn default_config() -> Config {
    Config {
        post_price: 10,
        reply_price: 5,
        upvote_price: 2,
        author_share_bps: 7500,
        register_grant: 100,
        wei_per_db: 1000000000000000,
    }
}

pub unconstrained fn setup_with_config(config: Config) -> (TestEnvironment, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let admin = env.create_light_account();
    let initializer_call = Voice::interface().constructor(admin, config);
    let voice_address =
        env.deploy("@voice/Voice").with_public_initializer(admin, initializer_call);
    (env, voice_address, admin)
}

pub unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
    setup_with_config(default_config())
}

// ---------------------------------------------------------------------
// What TXE can still cover after the imperative-phases redesign
// ---------------------------------------------------------------------
//
// Every user-facing function is a sponsoring entrypoint that ends the setup
// phase imperatively. The TXE server pre-enters the revertible phase for all
// calls ("Since TXE bypasses the account contract... minRevertibleSideEffectCounter
// = 1", txe_oracle_top_level_context), so any call that reaches end_setup()
// fails under TXE by construction. Happy paths and multi-step flows live in
// test/integration (real network, real phases, real fees). TXE keeps the
// checks that fire BEFORE end_setup, plus non-sponsored functions.
// Upstream ask: a TXE flow that starts in the setup phase for from=none.

#[test]
unconstrained fn test_initializer() {
    let (env, voice_address, admin) = setup();

    env.public_context_at(voice_address, |context| {
        let current_admin = context.storage_read(Voice::storage_layout().admin.slot);
        assert_eq(current_admin, admin);
    });
}

#[test(should_fail_with = "No profile registered for user")]
unconstrained fn test_post_without_profile_fails() {
    let (mut env, voice_address, _) = setup();
    let alice = env.create_light_account();

    let content = [0; 10];
    call_sponsored(env, alice, Voice::at(voice_address).post(alice, content, 0, 1));
}

#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn test_claim_unknown_type_fails() {
    let (mut env, voice_address, _) = setup();
    let alice = env.create_light_account();

    call_sponsored(env, alice, Voice::at(voice_address).claim(alice, 999, 1, 1));
}

/// With register_grant = 0 (real networks), the free-faucet door is closed.
#[test(should_fail_with = "Registration requires a claim")]
unconstrained fn test_register_gated_when_no_grant() {
    let mut config = default_config();
    config.register_grant = 0;
    let (mut env, voice_address, _) = setup_with_config(config);
    let alice = env.create_light_account();

    call_sponsored(env, alice, Voice::at(voice_address).register(alice, ALICE_NAME));
}

/// register_with_claim dispatches through the verifier registry like `claim`.
#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn test_register_with_claim_unknown_type_fails() {
    let mut config = default_config();
    config.register_grant = 0;
    let (mut env, voice_address, _) = setup_with_config(config);
    let alice = env.create_light_account();

    call_sponsored(
        env,
        alice,
        Voice::at(voice_address).register_with_claim(alice, ALICE_NAME, 3, 1, 1),
    );
}

// The sweep exact-amount reserve-drain fix ("Earnings do not match amount")
// needs a registered profile + a funded pot, both of which require ending the
// setup phase — so it lives in the integration tier (voice.test.ts). TXE keeps
// the config-bounds + admin checks below, which fire before end_setup.

/// Only the admin can schedule a config change.
#[test(should_fail_with = "Only admin can set config")]
unconstrained fn test_set_config_non_admin_fails() {
    let (mut env, voice_address, _) = setup();
    let alice = env.create_light_account();
    env.call_public(alice, Voice::at(voice_address).set_config(default_config()));
}

/// Config bounds: author_share_bps > 100% is rejected (would brick upvotes).
#[test(should_fail_with = "author_share_bps > 100%")]
unconstrained fn test_set_config_bad_share_fails() {
    let (mut env, voice_address, admin) = setup();
    let mut bad = default_config();
    bad.author_share_bps = 10001;
    env.call_public(admin, Voice::at(voice_address).set_config(bad));
}

/// Config bounds: wei_per_db == 0 is rejected (would brick top-ups).
#[test(should_fail_with = "wei_per_db must be > 0")]
unconstrained fn test_set_config_zero_wei_fails() {
    let (mut env, voice_address, admin) = setup();
    let mut bad = default_config();
    bad.wei_per_db = 0;
    env.call_public(admin, Voice::at(voice_address).set_config(bad));
}

#[test(should_fail_with = "Nothing to sweep")]
unconstrained fn test_sweep_zero_fails() {
    let (mut env, voice_address, _) = setup();
    let alice = env.create_light_account();
    call_sponsored(env, alice, Voice::at(voice_address).sweep(alice, 1, 0));
}

// ---------------------------------------------------------------------
// Grants (dev faucet — plain admin-paid function, fully TXE-testable)
// ---------------------------------------------------------------------

#[test]
unconstrained fn test_admin_grant() {
    let (mut env, voice_address, admin) = setup();
    let bob = env.create_light_account();

    // grant delivers bob's note with bob as tag sender — bob must be in scope.
    env.call_private_opts(
        admin,
        aztec::test::helpers::test_environment::CallPrivateOptions::new().with_additional_scopes(
            [bob],
        ),
        Voice::at(voice_address).grant(bob, 500),
    );

    let balance = env.execute_utility(Voice::at(voice_address).get_balance(bob));
    assert_eq(balance, 500);

    let (minted, _) = env.view_public(Voice::at(voice_address).get_supply());
    assert_eq(minted, 500);
}

#[test(should_fail_with = "Only admin can grant")]
unconstrained fn test_grant_non_admin_fails() {
    let (mut env, voice_address, _) = setup();
    let bob = env.create_light_account();

    env.call_private(bob, Voice::at(voice_address).grant(bob, 500));
}

#[test(should_fail_with = "Only admin can add verifiers")]
unconstrained fn test_set_verifier_non_admin_fails() {
    let (mut env, voice_address, _) = setup();
    let alice = env.create_light_account();
    env.call_public(alice, Voice::at(voice_address).set_verifier(3, alice, 10));
}
