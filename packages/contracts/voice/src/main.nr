use aztec::macros::aztec;

/// Voice — a pseudonymous social network where the app contract is also the FPC
/// and the currency ledger.
///
/// Users act under a pseudonym registered on-chain; the account<->pseudonym link
/// lives only in a private `ProfileNote`. The currency (dB, "decibels") is held as
/// private `BalanceNote`s. Every user-facing function is its own fee entrypoint:
/// it bills dB from the caller's notes, makes Voice the fee payer, and then does
/// its work — so Voice only ever sponsors its own functions, by construction.
///
/// Upvotes are pseudonymous, not blind: they burn/route dB and bump a public
/// per-message earnings pot without revealing *which* pseudonym upvoted, but each
/// upvote must flash at least one of the upvoter's claims ("someone from 🏢 X
/// liked this") — mandatory attribution, so no sponsored tx yields zero signal.
/// Authors sweep pots into private notes later.
#[aztec]
pub contract Voice {
    use aztec::macros::{
        events::event,
        functions::{allow_phase_change, external, initializer, internal, only_self, view},
        notes::note,
        storage::storage,
    };
    use aztec::history::storage::public_storage_historical_read;
    use aztec::messages::delivery::MessageDelivery;
    use aztec::note::{
        note_getter_options::NoteGetterOptions, note_viewer_options::NoteViewerOptions,
    };
    use aztec::protocol::{
        address::AztecAddress,
        constants::{FEE_JUICE_ADDRESS, MAX_TX_LIFETIME},
        hash::poseidon2_hash,
        traits::{Deserialize, Packable, Serialize},
    };
    use aztec::state_vars::{
        DelayedPublicMutable, Map, Owned, PrivateSet, PublicImmutable, PublicMutable,
        SingleUseClaim, StateVariable,
    };
    use fee_juice::FeeJuice;
    use iverifier::IVerifier;
    use eth_state_verifier::EthStateVerifier;
    use zkpassport_verifier::ZkPassportVerifier;

    // ------------------------------------------------------------------
    // Notes
    // ------------------------------------------------------------------

    /// dB balance. An owner may hold several notes (e.g. after sweeps); spending
    /// pops up to MAX_NOTES_PER_CHARGE and re-inserts the merged remainder.
    #[derive(Packable, Eq)]
    #[note]
    struct BalanceNote {
        balance: u128,
    }

    /// Max balance notes a single charge pops/sums. A holder of more small
    /// notes than this can be unable to spend despite a sufficient total —
    /// mitigated by sweep/topup merging remainders; a consolidation entrypoint
    /// is a known follow-up.
    global MAX_NOTES_PER_CHARGE: u32 = 4;

    /// Max claims an upvote may flash at once. Every upvote must carry at least
    /// one (attribution is mandatory — see `upvote`); the array is padded with
    /// zero-type entries the circuit skips. The app mirrors this cap.
    global MAX_ATTRIBUTIONS: u32 = 4;

    /// Max earnings pots collected in one call — by the standalone `sweep`
    /// (collect-all button) and folded into `post`/`upvote` (convenience). Zero-
    /// amount slots are padding the circuit skips. The app mirrors this cap.
    global MAX_SWEEPS: u32 = 4;

    /// Links an account to its pseudonym. Created once at registration; never
    /// nullified, only read.
    #[derive(Packable, Eq)]
    #[note]
    struct ProfileNote {
        pseudonym_id: Field,
    }

    // ------------------------------------------------------------------
    // Config
    // ------------------------------------------------------------------

    #[derive(Packable, Eq, Serialize, Deserialize)]
    pub struct Config {
        pub post_price: u128,
        pub reply_price: u128,
        pub upvote_price: u128,
        /// basis points of upvote_price routed to the author (rest burns)
        pub author_share_bps: u128,
        /// dev-mode signup grant; replaced by claim-gated registration later
        pub register_grant: u128,
        /// fee-juice wei per 1 dB for top-ups
        pub wei_per_db: u128,
    }

    /// A pluggable verifier: contract implementing the shared `verify` interface
    /// plus the dB reward for a successful claim of this type.
    #[derive(Packable, Eq)]
    pub struct VerifierConfig {
        pub verifier: AztecAddress,
        pub reward: u128,
    }

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    #[event]
    pub struct Registered {
        pseudonym_id: Field,
        name: [Field; 2],
    }

    #[event]
    pub struct MessagePosted {
        pseudonym_id: Field,
        message_id: Field,
        parent_id: Field,
        /// public: lets the author recompute message_id for `sweep` (message_id
        /// is already public, so publishing its preimage nonce reveals nothing new)
        nonce: Field,
        content: [Field; 10],
    }

    #[event]
    pub struct Upvoted {
        message_id: Field,
        // Mandatory, up to MAX_ATTRIBUTIONS. Non-zero (type, value) pairs are the
        // claims the upvoter chose to flash ("someone from 🏢 X · 🇪🇸 liked this");
        // trailing zero-type slots are padding the reader skips.
        attribution_types: [Field; MAX_ATTRIBUTIONS],
        attribution_values: [Field; MAX_ATTRIBUTIONS],
    }

    #[event]
    pub struct ClaimAttached {
        pseudonym_id: Field,
        claim_type: Field,
        claim_value: Field,
    }

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    /// Delay for config changes once bootstrapped, = MAX_TX_LIFETIME: the
    /// privacy-optimal choice (private config reads set the tx's
    /// expiration_timestamp to now + delay; at the protocol max, Voice txs are
    /// indistinguishable from contracts that never read mutable state), and
    /// every economics change gives users a full day's notice.
    global CONFIG_DELAY_S: u64 = MAX_TX_LIFETIME;
    /// Declared (generic) initial delay — see the storage comment.
    global CONFIG_INITIAL_DELAY_S: u64 = 0;

    /// Self-attested "supporter" pseudoclaim: not verifier-backed — `topup`
    /// accumulates the total Fee Juice (wei) a pseudonym has contributed into
    /// this badge. Public + trustless (the contract mints it from the actually
    /// bridged amount), but reveals roughly how much the pseudonym has funded.
    global SUPPORTER_CLAIM_TYPE: Field = 17;

    /// The EthStateVerifier registered for the balance claim doubles as the
    /// anchor verifier (`reward_anchor` relays into it). Balance is always
    /// registered wherever L1-state proofs — and thus anchoring — are used.
    global ANCHOR_CLAIM_TYPE: Field = 7;
    /// dB bounty Voice pays whoever relays a fresh L1 blockhash anchor — a
    /// public good every later balance/ENS/token proof free-rides on. Paid once
    /// per anchored block (nullifier), so it can't be farmed.
    global ANCHOR_BOUNTY: u128 = 50;
    /// Domain tag for the per-block anchor-bounty nullifier ("anchor").
    global ANCHOR_BOUNTY_TAG: Field = 0x616e63686f72;
    /// Per-pseudonym cap on sponsored `reward_anchor` bounties per epoch — an
    /// anti-farming / dB-inflation guard. A FAILED relay costs Voice nothing (an
    /// invalid L1->L2 message can't be proven, so the tx is never submitted; a
    /// block already rewarded or a reused slot is a duplicate nullifier, dropped
    /// at inclusion), so only SUCCESSFUL fresh anchors are ever paid. The caller
    /// claims a `slot` (`< ANCHOR_RATE_LIMIT`); its per-(pseudonym,epoch,slot)
    /// nullifier means each pseudonym can collect at most this many bounties per
    /// epoch (slots 0..N-1) before every slot collides.
    global ANCHOR_RATE_LIMIT: u32 = 10;
    /// Epoch length for the cap (1h). A prover can pick any anchor block within
    /// MAX_TX_LIFETIME, so the effective cap spans a few epochs, not exactly one
    /// — still bounded, which is the point.
    global ANCHOR_EPOCH_SECS: u64 = 3600;
    /// Domain tag for the per-(pseudonym, epoch, slot) rate-limit nullifier.
    global ANCHOR_RATE_TAG: Field = 0x616e6368726c;

    /// zkPassport registry-root anchoring reuses the reward_anchor incentive
    /// shape (`reward_registry_anchor`). The relay target is the ZkPassportVerifier
    /// registered for nationality (type 1) — both passport claim types share one
    /// verifier address, so either resolves it.
    global ZKP_ANCHOR_CLAIM_TYPE: Field = 1;
    /// Domain tag for the per-(certRoot, circuitRoot) registry-anchor bounty
    /// nullifier ("zkpanc"). Distinct from ANCHOR_BOUNTY_TAG so the two anchor
    /// families never collide.
    global ZKP_ANCHOR_BOUNTY_TAG: Field = 0x7a6b70616e63;
    /// Domain tag for the per-(pseudonym, epoch, slot) registry-anchor rate-limit
    /// nullifier ("zkprl"). Distinct from ANCHOR_RATE_TAG so the two anchor
    /// families' rate slots don't share a namespace.
    global ZKP_ANCHOR_RATE_TAG: Field = 0x7a6b70726c;

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
        // Admin-tunable economics with delayed effect. Declared with a
        // 0-second initial delay so the constructor's first scheduled value is
        // live immediately (no dead window on fresh deploys); the same
        // constructor raises the delay to CONFIG_DELAY_S (delay increases
        // apply instantly), so every post-deploy change is delayed. Reads from
        // private are constrained against historical state — no oracle trust.
        config: DelayedPublicMutable<Config, CONFIG_INITIAL_DELAY_S, Context>,
        // dB ledger — private notes per account
        balances: Owned<PrivateSet<BalanceNote, Context>, Context>,
        // account -> pseudonym, private
        profiles: Owned<PrivateSet<ProfileNote, Context>, Context>,
        // one pseudonym per account
        register_claims: Owned<SingleUseClaim<Context>, Context>,
        // pseudonym_id -> display name; init-once doubles as the uniqueness check
        directory: Map<Field, PublicImmutable<[Field; 2], Context>, Context>,
        // message_id -> author pseudonym (also: message existence)
        message_author: Map<Field, PublicMutable<Field, Context>, Context>,
        // message_id -> public counters
        upvotes: Map<Field, PublicMutable<u64, Context>, Context>,
        earnings: Map<Field, PublicMutable<u128, Context>, Context>,
        // message_id -> account -> single-use claim (one upvote per account per msg)
        upvote_claims: Map<Field, Owned<SingleUseClaim<Context>, Context>, Context>,
        // pluggable verifier registry: claim_type -> (verifier contract, reward).
        // PublicImmutable per type: privately readable, admin adds types over time
        // (init-once per claim_type).
        verifiers: Map<Field, PublicImmutable<VerifierConfig, Context>, Context>,
        // pseudonym_id -> claim_type -> publicly attached claim value
        claims: Map<Field, Map<Field, PublicMutable<Field, Context>, Context>, Context>,
        // public supply audit
        total_minted: PublicMutable<u128, Context>,
        total_burned: PublicMutable<u128, Context>,
    }

    // ------------------------------------------------------------------
    // Init
    // ------------------------------------------------------------------

    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress, config: Config) {
        self.storage.admin.initialize(admin);
        // Initial-delay-0 bootstrap: this value change matures NOW, then the
        // delay is raised for good (increases are immediate, decreases wait —
        // so nothing can ever shorten the notice users were promised).
        self.storage.config.schedule_value_change(config);
        self.storage.config.schedule_delay_change(CONFIG_DELAY_S);
    }

    /// Admin: schedule a config change. Takes effect CONFIG_DELAY_S after
    /// scheduling — the operator can tune the economics (PLAN §6: raise prices
    /// or lower the grant on a solvency dip) but never under anyone's feet.
    #[external("public")]
    fn set_config(new_config: Config) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can set config");
        // Reject values that would brick user flows: author_share_bps > 10000
        // makes upvote's `burn = price - author_share` underflow (unprovable),
        // and wei_per_db == 0 makes topup divide by zero. Admin-only + delayed,
        // so these are footguns, not exploits — but cheap to forbid.
        assert(new_config.author_share_bps <= 10000, "author_share_bps > 100%");
        assert(new_config.wei_per_db > 0, "wei_per_db must be > 0");
        self.storage.config.schedule_value_change(new_config);
    }

    // ------------------------------------------------------------------
    // Registration
    // ------------------------------------------------------------------

    /// Register a pseudonym for `user`, funded by the dev faucet: mints
    /// `register_grant` dB so the flow is usable without any claim. Only open
    /// where the config carries a grant — real networks deploy with
    /// `register_grant = 0`, which closes this sybil-friendly path entirely;
    /// there, `register_with_claim` is the only door in.
    #[external("private")]
    #[allow_phase_change]
    fn register(user: AztecAddress, name: [Field; 2]) {
        let config = self.storage.config.get_current_value();
        assert(config.register_grant > 0, "Registration requires a claim");
        let pseudonym_id = poseidon2_hash(name);

        // Gate sponsorship on the name being free as-of the anchor block, BEFORE
        // Voice pays — otherwise a taken name reverts only in `_register_public`
        // (after end_setup), letting anyone drain the reserve with sponsored
        // reverts. WithHash stores name[0] at the base slot, so a non-zero read
        // means taken. (Inlined, not a helper: the macro forbids self-taking
        // helpers.) The authoritative init-once check stays in the public phase.
        let dir_slot = self.storage.directory.at(pseudonym_id).get_storage_slot();
        let historical_name = public_storage_historical_read(
            self.context.get_anchor_block_header(),
            dir_slot,
            self.address,
        );
        assert(historical_name == 0, "Name already taken");

        // Voice sponsors by being the tx entrypoint (SubscriptionFPC's rule): at
        // the top of the call stack the contract controls the entire tx, so
        // nothing foreign can ride on its fee. Phase changes are imperative —
        // end_setup() itself rejects any call that isn't in the setup phase.
        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        // EVERYTHING below is in the revertible phase, so it is atomic with the
        // public uniqueness check in `_register_public`. If the name is taken,
        // `directory.initialize` reverts and ALL of this — the one-pseudonym
        // nullifier, the ProfileNote, and the grant — is squashed. Placing them
        // in the setup phase (as an earlier version did) let a crafted tx
        // persist a ProfileNote for a victim's pseudonym even when the public
        // check reverted → impersonation. (Matches the claim/sweep pattern.)
        self.storage.register_claims.at(user).claim();
        self.storage.profiles.at(user).insert(ProfileNote { pseudonym_id }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        self.storage.balances.at(user).insert(BalanceNote { balance: config.register_grant })
            .deliver(MessageDelivery::onchain_constrained().with_sender(user));

        self.enqueue_self._register_public(pseudonym_id, name, config.register_grant);
    }

    #[external("public")]
    #[only_self]
    fn _register_public(pseudonym_id: Field, name: [Field; 2], grant: u128) {
        // initialize() reverts on the second call for the same pseudonym => uniqueness
        self.storage.directory.at(pseudonym_id).initialize(name);
        self.storage.total_minted.write(self.storage.total_minted.read() + grant);
        self.emit(Registered { pseudonym_id, name });
    }

    /// Register a pseudonym by proving a claim — the door in on networks where
    /// the free faucet is closed (`register_grant = 0`). The registered verifier
    /// for `claim_type` checks the proof exactly as in `claim`; the claim reward
    /// is the signup grant (plus `register_grant` where one exists, so the two
    /// paths compose on dev networks). The claim nullifier fires here too: one
    /// human backs at most one pseudonym per claim type, across all accounts.
    #[external("private")]
    #[allow_phase_change]
    fn register_with_claim(
        user: AztecAddress,
        name: [Field; 2],
        claim_type: Field,
        claim_value: Field,
        secret: Field,
    ) {
        let config = self.storage.config.get_current_value();
        let pseudonym_id = poseidon2_hash(name);

        // Gate sponsorship on the name being free as-of the anchor block, before
        // Voice pays (same reserve-drain protection as `register`; a taken name
        // otherwise reverts only in the public phase, after end_setup). The
        // authoritative init-once uniqueness check stays revertible below.
        let dir_slot = self.storage.directory.at(pseudonym_id).get_storage_slot();
        let historical_name = public_storage_historical_read(
            self.context.get_anchor_block_header(),
            dir_slot,
            self.address,
        );
        assert(historical_name == 0, "Name already taken");

        // Same pluggable dispatch as `claim` (inlined: the aztec macro only
        // permits `self` in external/internal fns, so no shared helper).
        // Reverts for claim types no verifier was registered for.
        let verifier_config = self.storage.verifiers.at(claim_type).read();
        let result =
            self.call(IVerifier::at(verifier_config.verifier).verify(
                user, claim_type, claim_value, secret,
            ));
        assert(result[0] == claim_type, "Verifier returned wrong claim type");
        let verified_value = result[1];
        let unique_id = result[2];

        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        // Everything below is revertible and lands (or squashes) together with
        // the public uniqueness check — same atomicity as `register` + `claim`.
        self.storage.register_claims.at(user).claim();
        self.context.push_nullifier_unsafe(poseidon2_hash([claim_type, unique_id]));
        self.storage.profiles.at(user).insert(ProfileNote { pseudonym_id }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        let funding = config.register_grant + verifier_config.reward;
        self.storage.balances.at(user).insert(BalanceNote { balance: funding }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );

        // Two enqueued public calls, both revertible: minted supply is accounted
        // split across them (grant in _register_public, reward in _attach_claim).
        self.enqueue_self._register_public(pseudonym_id, name, config.register_grant);
        self.enqueue_self._attach_claim(
            pseudonym_id,
            claim_type,
            verified_value,
            verifier_config.reward,
        );
    }

    // ------------------------------------------------------------------
    // Posting
    // ------------------------------------------------------------------

    /// Publish a message (or a reply, when parent_id != 0) as `user`'s pseudonym.
    /// Bills the configured dB price and sponsors the tx fee.
    ///
    /// `sweep_nonces`/`sweep_amounts` fold in a collect of your own pots as a
    /// convenience (no separate tx). Affordability is checked against your
    /// CURRENT balance only — swept dB is credited in the revertible phase and
    /// never pre-funds the post (that would let a 0-balance author free-probe
    /// sponsored reverts). Pass all-zero to post without collecting.
    #[external("private")]
    #[allow_phase_change]
    fn post(
        user: AztecAddress,
        content: [Field; 10],
        parent_id: Field,
        nonce: Field,
        sweep_nonces: [Field; MAX_SWEEPS],
        sweep_amounts: [Field; MAX_SWEEPS],
    ) {
        let config = self.storage.config.get_current_value();
        let price = if parent_id == 0 { config.post_price } else { config.reply_price };

        // prove pseudonym ownership without revealing the account (read only)
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        // Debit — single destructive read, in the setup phase. Solvency needs no
        // separate pre-check: this whole function is private, so a failed assert
        // here aborts proof generation — the tx never exists and Voice never
        // sponsors it. Keeping the debit non-revertible also means a tx that
        // fails the *public* guards (dup message_id / missing parent — only
        // reachable by a buggy or malicious client) still costs the caller the
        // price, so probing Voice-sponsored reverts is never free. The one
        // accounting wrinkle: on such a revert `_publish`'s burn counter is
        // squashed while the debit persists, so total_burned undercounts — the
        // conservative direction for solvency (circulating dB is overstated).
        let notes = self.storage.balances.at(user).pop_notes(
            NoteGetterOptions::new().set_limit(MAX_NOTES_PER_CHARGE),
        );
        let mut sum: u128 = 0;
        for i in 0..MAX_NOTES_PER_CHARGE {
            if i < notes.len() {
                sum += notes.get_unchecked(i).balance;
            }
        }
        assert(sum >= price, "Insufficient dB balance");
        self.storage.balances.at(user).insert(BalanceNote { balance: sum - price }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );

        // Folded-in collect: check now (setup), credit after end_setup.
        let (total_swept, sweep_mids) =
            self.internal.check_sweeps(pseudonym_id, sweep_nonces, sweep_amounts);

        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        let message_id = poseidon2_hash([pseudonym_id, nonce]);
        self.enqueue_self._publish(pseudonym_id, message_id, parent_id, nonce, content, price);

        if total_swept != 0 {
            self.internal.credit_sweeps(user, sweep_mids, sweep_amounts, total_swept);
        }
    }

    #[external("public")]
    #[only_self]
    fn _publish(
        pseudonym_id: Field,
        message_id: Field,
        parent_id: Field,
        nonce: Field,
        content: [Field; 10],
        price: u128,
    ) {
        assert(self.storage.message_author.at(message_id).read() == 0, "Message already exists");
        if parent_id != 0 {
            assert(self.storage.message_author.at(parent_id).read() != 0, "Parent does not exist");
        }
        self.storage.message_author.at(message_id).write(pseudonym_id);
        self.storage.total_burned.write(self.storage.total_burned.read() + price);
        self.emit(MessagePosted { pseudonym_id, message_id, parent_id, nonce, content });
    }

    // ------------------------------------------------------------------
    // Upvotes — anonymous, claim-attributed (attribution wired in with verifiers)
    // ------------------------------------------------------------------

    /// Upvote a message, flashing one or more of your own claims: "someone from
    /// 🏢 aztec-labs.com · 🇪🇸 liked this". Attribution is **mandatory** — every
    /// (sponsored) upvote must carry at least one claim, so no free tx yields
    /// zero platform signal; the pseudonym itself is never revealed. Each
    /// attribution is proven against the upvoter's own claim in *historical*
    /// public state — a membership proof that never discloses which pseudonym's
    /// slot was read. Routes `author_share` of the price to the message's
    /// earnings pot and burns the rest.
    #[external("private")]
    #[allow_phase_change]
    fn upvote(
        user: AztecAddress,
        message_id: Field,
        attribution_types: [Field; MAX_ATTRIBUTIONS],
        attribution_values: [Field; MAX_ATTRIBUTIONS],
        sweep_nonces: [Field; MAX_SWEEPS],
        sweep_amounts: [Field; MAX_SWEEPS],
    ) {
        let config = self.storage.config.get_current_value();
        let price = config.upvote_price;

        // Mandatory claim attribution: prove every non-zero (type, value) against
        // the upvoter's own claim in historical public state (a read; reveals the
        // attribute, never the pseudonym), and require at least one.
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        let mut attribution_count: u32 = 0;
        for i in 0..MAX_ATTRIBUTIONS {
            let attribution_type = attribution_types[i];
            if attribution_type != 0 {
                let slot =
                    self.storage.claims.at(pseudonym_id).at(attribution_type).get_storage_slot();
                let attested = public_storage_historical_read(
                    self.context.get_anchor_block_header(),
                    slot,
                    self.address,
                );
                assert(attested != 0, "No such claim to attribute");
                assert(attested == attribution_values[i], "Attribution does not match claim");
                attribution_count += 1;
            }
        }
        assert(attribution_count >= 1, "Upvote must attribute at least one claim");

        // Debit — single destructive read, setup phase (same reasoning as
        // `post`): an insufficient balance fails this private assert at proving
        // time, so no tx exists and Voice never sponsors it; a tx that instead
        // fails the public existence guard (only reachable by a buggy or
        // malicious client) still pays the price, keeping revert-probing costly.
        let notes = self.storage.balances.at(user).pop_notes(
            NoteGetterOptions::new().set_limit(MAX_NOTES_PER_CHARGE),
        );
        let mut sum: u128 = 0;
        for i in 0..MAX_NOTES_PER_CHARGE {
            if i < notes.len() {
                sum += notes.get_unchecked(i).balance;
            }
        }
        assert(sum >= price, "Insufficient dB balance");
        self.storage.balances.at(user).insert(BalanceNote { balance: sum - price }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );

        // Folded-in collect: check now (setup), credit after end_setup.
        let (total_swept, sweep_mids) =
            self.internal.check_sweeps(pseudonym_id, sweep_nonces, sweep_amounts);

        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        // The one-upvote-per-(msg,user) nullifier stays revertible (after
        // end_setup), atomic with the public existence guard: upvoting a
        // non-existent message squashes it, so the user is not locked out of
        // upvoting that id if it comes to exist later.
        self.storage.upvote_claims.at(message_id).at(user).claim();

        let author_share = (price * config.author_share_bps) / 10000;
        let burn = price - author_share;
        self.enqueue_self._upvote_public(
            message_id,
            author_share,
            burn,
            attribution_types,
            attribution_values,
        );

        if total_swept != 0 {
            self.internal.credit_sweeps(user, sweep_mids, sweep_amounts, total_swept);
        }
    }

    #[external("public")]
    #[only_self]
    fn _upvote_public(
        message_id: Field,
        author_share: u128,
        burn: u128,
        attribution_types: [Field; MAX_ATTRIBUTIONS],
        attribution_values: [Field; MAX_ATTRIBUTIONS],
    ) {
        assert(self.storage.message_author.at(message_id).read() != 0, "Message does not exist");
        self.storage.upvotes.at(message_id).write(self.storage.upvotes.at(message_id).read() + 1);
        self.storage.earnings.at(message_id).write(
            self.storage.earnings.at(message_id).read() + author_share,
        );
        self.storage.total_burned.write(self.storage.total_burned.read() + burn);
        self.emit(Upvoted { message_id, attribution_types, attribution_values });
    }

    // ------------------------------------------------------------------
    // Claims: reveal something about yourself, earn dB
    // ------------------------------------------------------------------

    /// Admin: plug in a verifier for a claim type. Init-once per type — a
    /// verifier can't be swapped out from under existing claims.
    #[external("public")]
    fn set_verifier(claim_type: Field, verifier: AztecAddress, reward: u128) {
        assert(self.storage.admin.read() == self.msg_sender(), "Only admin can add verifiers");
        self.storage.verifiers.at(claim_type).initialize(VerifierConfig { verifier, reward });
    }

    /// Earn dB by proving a claim about yourself. The registered verifier for
    /// `claim_type` checks the proof (privately — nothing about *you* leaks) and
    /// returns a per-human `unique_id`; Voice nullifies (claim_type, unique_id)
    /// so every claim type is one-shot per human across all accounts and
    /// pseudonyms, mints the reward, and publicly attaches the claim value to
    /// your pseudonym.
    ///
    /// The nullifier, reward note, and public attachment all sit in the
    /// revertible phase: they land or fail together.
    #[external("private")]
    #[allow_phase_change]
    fn claim(user: AztecAddress, claim_type: Field, claim_value: Field, secret: Field) {
        // Reverts with "Trying to read from uninitialized PublicImmutable" for
        // claim types no verifier was registered for.
        let config = self.storage.verifiers.at(claim_type).read();

        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        // Pluggable dispatch through the IVerifier interface (an interface-only
        // contract crate, fee_juice_interface-style): every verifier implements
        //   verify(user, claim_type, claim_value, secret) -> [claim_type, claim_value, unique_id]
        let result =
            self.call(IVerifier::at(config.verifier).verify(user, claim_type, claim_value, secret));
        assert(result[0] == claim_type, "Verifier returned wrong claim type");
        let verified_value = result[1];
        let unique_id = result[2];

        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        // One claim per human per type, forever — revertible so a failed public
        // phase can't burn the claim without paying the reward.
        self.context.push_nullifier_unsafe(poseidon2_hash([claim_type, unique_id]));

        self.storage.balances.at(user).insert(BalanceNote { balance: config.reward }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );

        self.enqueue_self._attach_claim(pseudonym_id, claim_type, verified_value, config.reward);
    }

    #[external("public")]
    #[only_self]
    fn _attach_claim(pseudonym_id: Field, claim_type: Field, claim_value: Field, reward: u128) {
        self.storage.claims.at(pseudonym_id).at(claim_type).write(claim_value);
        self.storage.total_minted.write(self.storage.total_minted.read() + reward);
        self.emit(ClaimAttached { pseudonym_id, claim_type, claim_value });
    }

    /// Permissionless, Voice-sponsored anchor keeper + bounty. Relays a fresh L1
    /// blockhash anchor into the EthStateVerifier (so balance/ENS/token proofs
    /// can open recent block headers) and pays the relayer `ANCHOR_BOUNTY` dB.
    /// Voice sponsors the tx because anchoring is a public good and a fresh user
    /// has no fee juice to relay otherwise — which is what keeps the trustless
    /// anchor advancing without the admin.
    ///
    /// Unlike `claim`, the relay is a PUBLIC call (`anchor_root`) enqueued AFTER
    /// `end_setup`: setup-phase public calls must be fee-whitelisted and
    /// `anchor_root` isn't. So Voice commits to paying before the relay runs — a
    /// bad/duplicate message reverts the whole tx (no bounty), and posting the L1
    /// anchor message costs a griefer real gas, so subsidised relays stay bounded.
    /// One bounty per anchored block (nullifier), so it can't be farmed.
    #[external("private")]
    #[allow_phase_change]
    fn reward_anchor(
        user: AztecAddress,
        rate_slot: u32,
        block_number: Field,
        block_hash_hi: Field,
        block_hash_lo: Field,
        message_leaf_index: Field,
    ) {
        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        // The anchor verifier is the EthStateVerifier registered for balance.
        let config = self.storage.verifiers.at(ANCHOR_CLAIM_TYPE).read();

        // The relayer must be a registered pseudonym to receive the bounty (an
        // unregistered caller aborts HERE, in the private phase, before Voice
        // pays anything).
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        // Per-pseudonym per-epoch cap (anti-farming). Claim a slot; its
        // per-(pseudonym,epoch,slot) nullifier means reusing a slot is a
        // duplicate-nullifier tx, dropped at inclusion. So a pseudonym collects
        // at most ANCHOR_RATE_LIMIT bounties per epoch. (Failed relays are free
        // to Voice anyway — invalid messages don't prove, and an
        // already-rewarded block is a duplicate bounty nullifier, also dropped.)
        assert(rate_slot < ANCHOR_RATE_LIMIT, "Anchor rate slot out of range");
        let epoch =
            self.context.get_anchor_block_header().global_variables.timestamp / ANCHOR_EPOCH_SECS;
        self.context.push_nullifier_unsafe(poseidon2_hash([
            ANCHOR_RATE_TAG,
            pseudonym_id,
            epoch as Field,
            rate_slot as Field,
        ]));

        self.context.set_as_fee_payer();
        self.context.end_setup();

        // Relay (public, revertible): consumes the L1->L2 anchor message AS the
        // verifier and records the blockhash. A bad/duplicate message reverts.
        self.enqueue(EthStateVerifier::at(config.verifier).anchor_root(
            block_number,
            block_hash_hi,
            block_hash_lo,
            message_leaf_index,
        ));

        // One bounty per anchored block — can't be farmed by re-relaying the
        // same block via a fresh message.
        self.context.push_nullifier_unsafe(poseidon2_hash([ANCHOR_BOUNTY_TAG, block_number]));

        self.storage.balances.at(user).insert(BalanceNote { balance: ANCHOR_BOUNTY }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        self.enqueue_self._minted(ANCHOR_BOUNTY);
    }

    /// Permissionless, Voice-sponsored keeper + bounty for zkPassport's Ethereum
    /// registry roots — the twin of `reward_anchor`. Relays a fresh
    /// (certRoot, circuitRoot) message from the L1 RegistryAnchor into the
    /// ZkPassportVerifier (so passport proofs can be checked against current
    /// registry roots) and pays the relayer `ANCHOR_BOUNTY` dB. Voice sponsors it
    /// for the same reason as reward_anchor: keeping the roots fresh is a public
    /// good and a fresh relayer may have no fee juice otherwise.
    ///
    /// Same safety shape as reward_anchor: the relay is a PUBLIC call enqueued
    /// AFTER end_setup, so Voice commits to paying before it runs — a bad or
    /// duplicate message reverts the whole tx (no bounty), and posting the L1
    /// message costs a griefer real gas. One bounty per (certRoot, circuitRoot)
    /// pair (nullifier), plus the per-(pseudonym, epoch, slot) rate cap, so it
    /// can't be farmed.
    #[external("private")]
    #[allow_phase_change]
    fn reward_registry_anchor(
        user: AztecAddress,
        rate_slot: u32,
        cert_root: Field,
        circuit_root: Field,
        message_leaf_index: Field,
    ) {
        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        // The registry-anchor verifier is the ZkPassportVerifier registered for
        // the nationality claim (both passport types share one address).
        let config = self.storage.verifiers.at(ZKP_ANCHOR_CLAIM_TYPE).read();

        // The relayer must be a registered pseudonym to receive the bounty (an
        // unregistered caller aborts HERE, in private, before Voice pays anything).
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        // Per-pseudonym per-epoch cap (anti-farming), same shape as reward_anchor
        // but a distinct domain tag so the two anchor families don't share slots.
        assert(rate_slot < ANCHOR_RATE_LIMIT, "Anchor rate slot out of range");
        let epoch =
            self.context.get_anchor_block_header().global_variables.timestamp / ANCHOR_EPOCH_SECS;
        self.context.push_nullifier_unsafe(poseidon2_hash([
            ZKP_ANCHOR_RATE_TAG,
            pseudonym_id,
            epoch as Field,
            rate_slot as Field,
        ]));

        self.context.set_as_fee_payer();
        self.context.end_setup();

        // Relay (public, revertible): consumes the L1->L2 registry-root message
        // AS the verifier and records both roots. A bad/duplicate message reverts.
        self.enqueue(ZkPassportVerifier::at(config.verifier).anchor_registry_root(
            cert_root,
            circuit_root,
            message_leaf_index,
        ));

        // One bounty per (cert, circuit) root pair — can't be farmed by
        // re-relaying the same roots via a fresh message.
        self.context.push_nullifier_unsafe(poseidon2_hash([
            ZKP_ANCHOR_BOUNTY_TAG,
            cert_root,
            circuit_root,
        ]));

        self.storage.balances.at(user).insert(BalanceNote { balance: ANCHOR_BOUNTY }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        self.enqueue_self._minted(ANCHOR_BOUNTY);
    }

    // ------------------------------------------------------------------
    // Sweep: collect a message's earnings pot into private dB notes
    // ------------------------------------------------------------------

    /// Collect the earnings pots of up to `MAX_SWEEPS` messages you authored —
    /// the app's general "collect all" button. For each non-zero slot the caller
    /// passes the pot value it read (`sweep_amounts[i]`) for the message at
    /// (its pseudonym, `sweep_nonces[i]`); the setup phase historical-reads and
    /// matches it EXACTLY before Voice becomes fee payer, so a wrong amount fails
    /// in private (no tx, no sponsorship) rather than draining the reserve via a
    /// post-`end_setup` revert. Authorship is enforced by construction (the
    /// message_id is derived from the *caller's* pseudonym). The credit note and
    /// pot subtractions are revertible (after `end_setup`), atomic together.
    #[external("private")]
    #[allow_phase_change]
    fn sweep(
        user: AztecAddress,
        sweep_nonces: [Field; MAX_SWEEPS],
        sweep_amounts: [Field; MAX_SWEEPS],
    ) {
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        assert(profile_notes.len() == 1, "No profile registered for user");
        let pseudonym_id = profile_notes.get(0).note.pseudonym_id;

        // Check in setup (historical reads gate sponsorship on the exact
        // amounts), do in revertible (the credit note + public pot subtracts).
        let (total_swept, sweep_mids) =
            self.internal.check_sweeps(pseudonym_id, sweep_nonces, sweep_amounts);
        assert(total_swept != 0, "Nothing to sweep");

        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        self.context.set_as_fee_payer();
        self.context.end_setup();

        self.internal.credit_sweeps(user, sweep_mids, sweep_amounts, total_swept);
    }

    /// Historical-read each requested pot and match its amount EXACTLY (the
    /// reserve-drain guard: a wrong amount fails here, in the setup phase, so no
    /// tx exists and Voice never sponsors). Returns the collected total and the
    /// per-slot message ids. Reads only — safe before `set_as_fee_payer`. Shared
    /// by `sweep` and the folded-in collect in `post`/`upvote`.
    #[internal("private")]
    fn check_sweeps(
        pseudonym_id: Field,
        sweep_nonces: [Field; MAX_SWEEPS],
        sweep_amounts: [Field; MAX_SWEEPS],
    ) -> (u128, [Field; MAX_SWEEPS]) {
        let mut total_swept: u128 = 0;
        let mut sweep_mids: [Field; MAX_SWEEPS] = [0; MAX_SWEEPS];
        for i in 0..MAX_SWEEPS {
            if sweep_amounts[i] != 0 {
                let mid = poseidon2_hash([pseudonym_id, sweep_nonces[i]]);
                sweep_mids[i] = mid;
                let slot = self.storage.earnings.at(mid).get_storage_slot();
                let historical = public_storage_historical_read(
                    self.context.get_anchor_block_header(),
                    slot,
                    self.address,
                );
                assert(historical == sweep_amounts[i], "Earnings do not match amount");
                total_swept += sweep_amounts[i] as u128;
            }
        }
        (total_swept, sweep_mids)
    }

    /// Credit the collected total and subtract each pot — the revertible "do"
    /// half of a sweep. Must run AFTER `end_setup`: the credit note and the
    /// public pot subtractions squash together on any revert (never a credit
    /// without its subtraction).
    #[internal("private")]
    fn credit_sweeps(
        user: AztecAddress,
        sweep_mids: [Field; MAX_SWEEPS],
        sweep_amounts: [Field; MAX_SWEEPS],
        total_swept: u128,
    ) {
        self.storage.balances.at(user).insert(BalanceNote { balance: total_swept }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        for i in 0..MAX_SWEEPS {
            if sweep_amounts[i] != 0 {
                self.enqueue_self._sweep_public(sweep_mids[i], sweep_amounts[i] as u128);
            }
        }
    }

    #[external("public")]
    #[only_self]
    fn _sweep_public(message_id: Field, amount: u128) {
        // Subtract, don't zero: pots only ever grow between the setup-phase
        // historical read and inclusion (upvotes add; only the author sweeps, and
        // the wallet never bundles the same pot twice), so `current >= amount`
        // holds and the delta is left for next time. This makes a folded-in
        // collect race-safe — a pot that grew mid-tx can't revert the post/upvote
        // it rode with — and removes the standalone sweep's retry-on-race.
        let current = self.storage.earnings.at(message_id).read();
        assert(current >= amount, "Earnings changed, retry sweep");
        self.storage.earnings.at(message_id).write(current - amount);
    }

    // ------------------------------------------------------------------
    // Funding: fee-juice top-up
    // ------------------------------------------------------------------

    /// Top up: claim a bridged L1->L2 fee-juice deposit into Voice's balance and
    /// mint dB for it. This is how the sponsorship reserve grows — and because the
    /// tx pays for itself out of the claimed juice, top-ups work even when the
    /// reserve is empty.
    #[external("private")]
    #[allow_phase_change]
    fn topup(user: AztecAddress, amount: u128, secret: Field, message_leaf_index: Field) {
        assert(
            self.context.maybe_msg_sender().is_none(),
            "Sponsored calls must be top of stack",
        );
        let config = self.storage.config.get_current_value();
        let minted = amount / config.wei_per_db;
        assert(minted > 0, "Top-up too small");
        self.context.set_as_fee_payer();
        self.call(FeeJuice::at(FEE_JUICE_ADDRESS).claim_and_end_setup(
            self.address,
            amount,
            secret,
            message_leaf_index,
        ));
        // Mint the dB note AFTER end_setup (the FeeJuice claim ends the setup
        // phase), so it lands atomically with the `_minted` supply bump — a
        // revert squashes both, never the note alone.
        self.storage.balances.at(user).insert(BalanceNote { balance: minted }).deliver(
            MessageDelivery::onchain_constrained().with_sender(user),
        );
        self.enqueue_self._minted(minted);

        // Attach/accumulate the supporter badge if this account has a pseudonym
        // (topping up pre-registration is allowed — it just earns no badge).
        // `pseudonym_id == 0` is the "no profile" sentinel (poseidon2(name) is
        // never 0), which `_add_support` no-ops on.
        let profile_options = NoteGetterOptions::new().set_limit(1);
        let profile_notes = self.storage.profiles.at(user).get_notes(profile_options);
        let pseudonym_id = if profile_notes.len() == 1 {
            profile_notes.get(0).note.pseudonym_id
        } else {
            0
        };
        self.enqueue_self._add_support(pseudonym_id, amount);
    }

    #[external("public")]
    #[only_self]
    fn _minted(amount: u128) {
        self.storage.total_minted.write(self.storage.total_minted.read() + amount);
    }

    /// Accumulate `amount` (Fee Juice wei) into the pseudonym's supporter badge.
    /// No-ops for the sentinel pseudonym 0 (a top-up by an unregistered account).
    #[external("public")]
    #[only_self]
    fn _add_support(pseudonym_id: Field, amount: u128) {
        if pseudonym_id != 0 {
            let updated =
                self.storage.claims.at(pseudonym_id).at(SUPPORTER_CLAIM_TYPE).read() + amount as Field;
            self.storage.claims.at(pseudonym_id).at(SUPPORTER_CLAIM_TYPE).write(updated);
            self.emit(ClaimAttached {
                pseudonym_id,
                claim_type: SUPPORTER_CLAIM_TYPE,
                claim_value: updated,
            });
        }
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    #[external("utility")]
    unconstrained fn get_balance(owner: AztecAddress) -> u128 {
        let options = NoteViewerOptions::new();
        let notes = self.storage.balances.at(owner).view_notes(options);
        let mut sum: u128 = 0;
        for i in 0..notes.max_len() {
            if i < notes.len() {
                sum += notes.get_unchecked(i).balance;
            }
        }
        sum
    }

    #[external("utility")]
    unconstrained fn get_pseudonym_id(owner: AztecAddress) -> Field {
        let options = NoteViewerOptions::new().set_limit(1);
        let notes = self.storage.profiles.at(owner).view_notes(options);
        if notes.len() == 1 {
            notes.get(0).pseudonym_id
        } else {
            0
        }
    }

    #[external("public")]
    #[view]
    fn get_name(pseudonym_id: Field) -> [Field; 2] {
        self.storage.directory.at(pseudonym_id).read()
    }

    #[external("public")]
    #[view]
    fn is_registered(pseudonym_id: Field) -> bool {
        self.storage.directory.at(pseudonym_id).is_initialized()
    }

    #[external("public")]
    #[view]
    fn get_upvotes(message_id: Field) -> u64 {
        self.storage.upvotes.at(message_id).read()
    }

    #[external("public")]
    #[view]
    fn get_earnings(message_id: Field) -> u128 {
        self.storage.earnings.at(message_id).read()
    }

    #[external("public")]
    #[view]
    fn get_author(message_id: Field) -> Field {
        self.storage.message_author.at(message_id).read()
    }

    #[external("public")]
    #[view]
    fn get_supply() -> (u128, u128) {
        (self.storage.total_minted.read(), self.storage.total_burned.read())
    }

    #[external("public")]
    #[view]
    fn get_claim(pseudonym_id: Field, claim_type: Field) -> Field {
        self.storage.claims.at(pseudonym_id).at(claim_type).read()
    }

    /// Registered verifier for a claim type; reverts when none is set
    /// (deploy scripts use success/revert as the idempotency signal).
    #[external("public")]
    #[view]
    fn get_verifier(claim_type: Field) -> AztecAddress {
        self.storage.verifiers.at(claim_type).read().verifier
    }

    /// Reward for a claim type; reverts when no verifier is set.
    #[external("public")]
    #[view]
    fn get_reward(claim_type: Field) -> u128 {
        self.storage.verifiers.at(claim_type).read().reward
    }

    #[external("public")]
    #[view]
    fn get_admin() -> AztecAddress {
        self.storage.admin.read()
    }

    /// The config currently in effect.
    #[external("public")]
    #[view]
    fn get_config() -> Config {
        self.storage.config.get_current_value()
    }

    /// The scheduled config and the timestamp it takes effect at (which may be
    /// in the past — then it equals the current config). Dashboard food.
    #[external("public")]
    #[view]
    fn get_scheduled_config() -> (Config, u64) {
        self.storage.config.get_scheduled_value()
    }
}
