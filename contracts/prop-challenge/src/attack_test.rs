//! Attacks on the whole system: the program, the venue, the oracle and the
//! token together.
//!
//! - `nobody_gets_anything_without_the_right_signature` calls every function
//!   that changes something without a signature, and with the attacker's own.
//! - `hostile_worlds_keep_the_books_and_the_outcomes` runs long random games
//!   in which traders who know the future prices, strangers and the admin do
//!   whatever the contracts let them, and checks the books after every move.
//!   At the end everybody leaves, and nothing may stay locked up.
//! - `a_price_source_cannot_use_the_signature_of_a_call_that_reads_it` sells
//!   a product whose price source tries to spend what its callers hold.

extern crate std;

use super::test::*;
use super::*;
use soroban_sdk::{
    testutils::{
        cost_estimate::{InvocationResourceLimits, NetworkInvocationResourceLimits},
        Address as _, MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    Bytes, IntoVal, Val,
};
use std::collections::BTreeMap;
use venue::{
    AccountState, BracketsReq, Error as VenueError, OpenReq, OrderReq, Placement, PricedReq,
    Side as VenueSide, Status as VenueStatus, Venue, VenueClient as VenueTestClient,
};

/// Everything a stranger could try to change, as one value to compare.
fn snapshot(s: &Setup, ids: &[u64]) -> std::string::String {
    let (c, v) = (s.client(), s.venue());
    let mut out = std::format!("{:?} {:?}", c.vault(), c.products());
    for id in ids {
        out += &std::format!("{:?}", c.try_challenge(id));
        out += &std::format!("{:?} {:?}", v.try_state(id), v.delegate(id));
    }
    for who in [&s.trader, &s.admin, &s.program] {
        out += &std::format!(" {}", s.balance(who));
    }
    out
}

#[test]
fn nobody_gets_anything_without_the_right_signature() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    c.add_product(&s.demo_sprint(), &true);
    // One challenge with a payout due, one at its first target, and one with
    // an order and a delegate.
    let paid = c.join(&s.trader, &0);
    let funded = s.fund(paid);
    s.round_trip(funded, 4);
    let passed = c.join(&s.trader, &0);
    s.round_trip(passed, 2);
    let busy = c.join(&s.trader, &0);
    s.open_btc(busy, VenueSide::Long);
    let agent = Address::generate(&s.env);
    v.set_delegate(&s.trader, &busy, &agent, &1_000);
    StellarAssetClient::new(&s.env, &s.token).mint(&s.admin, &(50 * TOKEN));

    let env = &s.env;
    let thief = Address::generate(env);
    let (program, venue) = (&s.program, &s.venue);
    let order: Val = OrderReq::Open(OpenReq {
        market: 0,
        side: VenueSide::Long,
        notional: TOKEN,
    })
    .into_val(env);
    let product: Val = s.demo_sprint().into_val(env);
    let info = v.info(&busy);
    // (contract, function, arguments): in the victim's name, then the same
    // with the thief's own address wherever a caller is named.
    let calls: std::vec::Vec<(&Address, &str, Vec<Val>)> = std::vec![
        (program, "add_product", (product, true).into_val(env)),
        (program, "set_active", (0u32, false).into_val(env)),
        (program, "withdraw_free", (&thief, TOKEN).into_val(env)),
        (program, "fund_vault", (&s.admin, TOKEN).into_val(env)),
        (program, "join", (&s.trader, 0u32).into_val(env)),
        (program, "progress", (&s.trader, passed).into_val(env)),
        (program, "progress", (&thief, passed).into_val(env)),
        (program, "claim", (&s.trader, paid).into_val(env)),
        (program, "claim", (&thief, paid).into_val(env)),
        (venue, "place", (&s.trader, busy, order).into_val(env)),
        (venue, "place", (&thief, busy, order).into_val(env)),
        (venue, "place", (&agent, busy, order).into_val(env)),
        (venue, "cancel", (&s.trader, busy, 1u32).into_val(env)),
        (venue, "cancel", (&thief, busy, 1u32).into_val(env)),
        (
            venue,
            "set_delegate",
            (&s.trader, busy, &thief, 500u32).into_val(env)
        ),
        (
            venue,
            "set_delegate",
            (&thief, busy, &thief, 500u32).into_val(env)
        ),
        (
            venue,
            "set_delegate",
            (&agent, busy, &thief, 500u32).into_val(env)
        ),
        (venue, "revoke_delegate", (&s.trader, busy).into_val(env)),
        (venue, "revoke_delegate", (&thief, busy).into_val(env)),
        (
            venue,
            "open_account",
            (
                program,
                &s.trader,
                &info.oracle,
                &info.markets,
                &info.limits,
                0u64
            )
                .into_val(env)
        ),
        // Once deployed, nothing can be set up again.
        (
            program,
            "__constructor",
            (&thief, venue, &s.token).into_val(env)
        ),
        (&s.oracle, "seal", ().into_val(env)),
        (
            &s.oracle,
            "load",
            (
                Asset::Other(Symbol::new(env, "BTC")),
                0u32,
                Vec::from_array(env, [P])
            )
                .into_val(env)
        ),
    ];
    let ids = [paid, funded, passed, busy];
    let before = snapshot(&s, &ids);
    for (contract, name, args) in &calls {
        let f = Symbol::new(env, name);
        let call = || env.try_invoke_contract::<Val, Error>(contract, &f, args.clone());
        // No signature at all.
        env.set_auths(&[]);
        assert!(call().is_err(), "{name} went through unsigned");
        // The thief signs exactly this call, with everything under it.
        env.mock_auths(&[MockAuth {
            address: &thief,
            invoke: &MockAuthInvoke {
                contract,
                fn_name: name,
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        assert!(call().is_err(), "{name} went through for a stranger");
        env.mock_all_auths();
        assert_eq!(snapshot(&s, &ids), before, "{name} changed something");
    }
    // No function changes the code, the admin or the venue.
    for (contract, name) in [
        (program, "upgrade"),
        (program, "set_admin"),
        (venue, "upgrade"),
        (venue, "set_owner"),
        (&s.oracle, "upgrade"),
    ] {
        let args: Vec<Val> = (Bytes::new(env),).into_val(env);
        assert!(env
            .try_invoke_contract::<Val, Error>(contract, &Symbol::new(env, name), args)
            .is_err());
    }
    // With the right signatures the same calls do go through, so the
    // refusals above are about the signature and nothing else.
    assert!(c.claim(&s.trader, &paid) > 0);
    assert_eq!(c.progress(&s.trader, &passed), Stage::Phase2);
    v.place(
        &agent,
        &busy,
        &OrderReq::Open(OpenReq {
            market: 0,
            side: VenueSide::Long,
            notional: TOKEN,
        }),
    );
    v.revoke_delegate(&s.trader, &busy);
}

/// A small deterministic random source (xorshift64*), so a failing game can
/// be played again from its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    /// A number in `0..n`.
    fn below(&mut self, n: u64) -> u64 {
        (self.next() >> 11) % n
    }
    fn range(&mut self, lo: i128, hi: i128) -> i128 {
        lo + i128::from(self.below((hi - lo + 1) as u64))
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
    fn pick<'a, T>(&mut self, of: &'a [T]) -> Option<&'a T> {
        if of.is_empty() {
            return None;
        }
        Some(&of[self.below(of.len() as u64) as usize])
    }
}

/// A price path that moves up to 1.5 % a tick.
fn walk(rng: &mut Rng, n: usize) -> std::vec::Vec<i128> {
    let mut px = 100 * P;
    (0..n)
        .map(|_| {
            px += px * rng.range(-150, 150) / 10_000;
            px
        })
        .collect()
}

/// Seconds between prices in the games: a day has 96 ticks, so days pass, and
/// with them the time of accounts nobody uses.
const TICK: u64 = 900;

/// The price at a time: the series plays forward and then backward.
fn btc_at(series: &[i128], t: u64) -> i128 {
    let turn = 2 * series.len() - 2;
    let k = (t / TICK - START_TIME / TICK) as usize % turn;
    series[k.min(turn - k)]
}

/// What a venue call said: its result or its own error, never a crash.
fn answer<T, C: core::fmt::Debug, H: core::fmt::Debug>(
    got: Result<Result<T, C>, Result<VenueError, H>>,
) -> Result<T, VenueError> {
    match got {
        Ok(v) => Ok(v.unwrap()),
        Err(e) => Err(e.expect("a venue error")),
    }
}

/// The first tick after a time.
fn next(t: u64) -> u64 {
    t - t % TICK + TICK
}

/// A running game: the challenges sold in it, and a second venue on which
/// every account has a twin that only its trader ever touches.
struct Game<'a> {
    s: &'a Setup,
    mirror: VenueTestClient<'a>,
    /// Account on the venue -> its twin on the mirror.
    twins: BTreeMap<u64, u64>,
    traders: std::vec::Vec<Address>,
    stranger: Address,
    /// Challenges bought, with the cap each was sold with.
    bought: std::vec::Vec<(u64, i128)>,
    /// Tokens sent to the program outside of any call.
    stray: i128,
    minted: i128,
    /// How often something interesting happened, so that the game is known
    /// to reach it.
    seen: BTreeMap<&'static str, u32>,
}

impl Game<'_> {
    fn saw(&mut self, what: &'static str) {
        *self.seen.entry(what).or_default() += 1;
    }

    /// The trader's own call, on the account and on its twin: always an
    /// answer, never a crash. The twin is never advanced by anyone else, so
    /// it may be further behind and only queue what the account can already
    /// judge; when both judge, they agree. A full queue is worked off first.
    fn act<T>(
        &mut self,
        ch: &Challenge,
        queued: impl Fn(&T) -> bool,
        call: impl Fn(&VenueTestClient, u64) -> Result<T, VenueError>,
    ) -> Option<T> {
        let on = |venue: &VenueTestClient, id: u64| {
            let mut got = call(venue, id);
            while matches!(got, Err(VenueError::QueueFull)) {
                venue.advance(&id, &u64::MAX);
                got = call(venue, id);
            }
            got
        };
        let a = on(&self.s.venue(), ch.account);
        let b = on(&self.mirror, self.twins[&ch.account]);
        if a.as_ref().is_ok_and(&queued) || b.as_ref().is_ok_and(&queued) {
            self.saw("queued");
        } else {
            assert_eq!(a.as_ref().err(), b.as_ref().err());
        }
        a.ok()
    }

    fn place(&mut self, ch: &Challenge, req: &OrderReq) -> Option<Placement> {
        let placed = self.act(
            ch,
            |p: &Placement| p.queued,
            |venue, id| answer(venue.try_place(&ch.trader, &id, req)),
        );
        self.saw(if placed.is_some() {
            "order"
        } else {
            "refused order"
        });
        // It can fill only at a price nobody could have seen when it was made.
        assert!(placed.as_ref().is_none_or(|p| p.active_from > self.s.now()));
        placed
    }

    fn cancel(&mut self, ch: &Challenge, order: u32) {
        self.act(
            ch,
            |queued| *queued,
            |venue, id| answer(venue.try_cancel(&ch.trader, &id, &order)),
        );
    }

    /// A trader who knows the prices to come: the best trade of the next
    /// ticks that never goes far against them, with its exit set in advance.
    fn expert(&mut self, ch: &Challenge, btc: &[i128]) {
        let Some(p) = ({
            let from = btc_at(btc, next(self.s.now()));
            let mut best = (0, VenueSide::Long, 0, 0);
            for (side, sign) in [(VenueSide::Long, 1), (VenueSide::Short, -1)] {
                for hold in 1..=8u64 {
                    let px = btc_at(btc, next(self.s.now()) + hold * TICK);
                    let gain = sign * (px - from) * 10_000 / from;
                    if gain < -60 {
                        break;
                    }
                    if gain > best.0 {
                        best = (gain, side, px, hold);
                    }
                }
            }
            (best.0 > 40).then_some(best)
        }) else {
            return;
        };
        let open = OrderReq::Open(OpenReq {
            market: 0,
            side: p.1,
            notional: 4_000 * TOKEN,
        });
        if let Some(placed) = self.place(ch, &open).filter(|p| !p.queued) {
            self.place(
                ch,
                &OrderReq::Brackets(BracketsReq {
                    position: placed.order,
                    stop_loss: None,
                    take_profit: Some(p.2),
                }),
            );
            self.s.at(next(self.s.now()) + p.3 * TICK + TICK * 5 / 2);
            self.saw("expert trade");
        }
    }

    /// The trader does something, sensible or not, knowing the price in five
    /// ticks. `st` is the account as they last saw it.
    fn trade(&mut self, rng: &mut Rng, ch: &Challenge, st: &AccountState, btc: &[i128]) {
        let market_now = btc_at(btc, self.s.now());
        let up = btc_at(btc, self.s.now() + 5 * TICK) > market_now;
        let side = if up != rng.chance(15) {
            VenueSide::Long
        } else {
            VenueSide::Short
        };
        let notional = rng.range(1, 4_500 * TOKEN);
        let price = (market_now * rng.range(9_700, 10_300) / 10_000).max(1);
        let market = rng.below(3) as u32;
        let position = st
            .positions
            .get(rng.below(u64::from(st.positions.len()).max(1)) as u32)
            .map(|p| p.id);
        let any_id = rng.below(u64::from(st.next_id) + 2) as u32;
        let req = match rng.below(12) {
            0..=3 => OrderReq::Open(OpenReq {
                market: 0,
                side,
                notional,
            }),
            4 => OrderReq::Open(OpenReq {
                market,
                side,
                notional: rng.range(-2, 3),
            }),
            5 => OrderReq::Limit(PricedReq {
                market,
                side,
                notional,
                price,
            }),
            6 => OrderReq::Stop(PricedReq {
                market,
                side,
                notional,
                price,
            }),
            7..=9 => OrderReq::Close(position.unwrap_or(any_id)),
            _ => OrderReq::Brackets(BracketsReq {
                position: position.unwrap_or(any_id),
                stop_loss: rng.chance(70).then_some(price),
                take_profit: rng
                    .chance(70)
                    .then_some(market_now * rng.range(9_700, 10_300) / 10_000),
            }),
        };
        if rng.chance(15) {
            let order = st
                .orders
                .get(rng.below(u64::from(st.orders.len()).max(1)) as u32)
                .map_or(any_id, |o| o.id);
            self.cancel(ch, order);
        } else {
            self.place(ch, &req);
        }
    }

    /// Open the twin of an account the program just opened.
    fn twin(&mut self, account: u64) {
        let i = self.s.venue().info(&account);
        let t = self.mirror.open_account(
            &i.manager,
            &i.owner,
            &i.oracle,
            &i.markets,
            &i.limits,
            &i.finality_lag,
        );
        assert!(self.twins.insert(account, t).is_none());
    }

    /// The books after a move, whoever made it.
    fn check(&self, before: &BTreeMap<u64, Challenge>) -> BTreeMap<u64, Challenge> {
        let c = self.s.client();
        let vault = c.vault();
        let held = self.s.balance(&self.s.program);
        assert!(vault.free >= 0 && vault.reserved >= 0, "{vault:?}");
        assert_eq!(held, vault.free + vault.reserved + self.stray, "{vault:?}");
        let mut now = BTreeMap::new();
        let (mut reserved, mut paid, mut fees) = (0, 0, 0);
        for (id, cap) in &self.bought {
            let ch = c.challenge(id);
            assert!(ch.reserved >= 0 && ch.paid >= 0);
            // The cap bounds everything a challenge is ever paid, and all of
            // it stays reserved until the challenge is over. Only an expired
            // account with a payout due keeps less: that payout.
            assert!(ch.reserved + ch.paid <= *cap);
            if ch.stage.is_over() {
                assert_eq!(ch.reserved, 0);
            } else if ch.reserved + ch.paid < *cap {
                let status = self.s.venue().summary(&ch.account).status;
                assert_eq!((ch.stage, status), (Stage::Funded, VenueStatus::Expired));
                assert!(ch.reserved > 0);
            }
            // Profit used up is never less than what was paid for it.
            assert!(ch.claimed >= ch.paid);
            if let Some(b) = before.get(id) {
                assert!(ch.stage as u32 >= b.stage as u32);
                assert!(ch.paid >= b.paid && ch.claimed >= b.claimed);
                assert_eq!((&ch.trader, ch.product), (&b.trader, b.product));
                // A new account comes with a new stage, and only then.
                let moved = ch.account != b.account;
                assert_eq!(moved, ch.stage != b.stage && !ch.stage.is_over());
                if b.stage.is_over() {
                    assert_eq!(&ch, b);
                }
            }
            let i = self.s.venue().info(&ch.account);
            assert_eq!((&i.owner, &i.manager), (&ch.trader, &self.s.program));
            reserved += ch.reserved;
            paid += ch.paid;
            fees += ch.fee;
            now.insert(*id, ch);
        }
        assert_eq!(vault.reserved, reserved);
        assert_eq!((vault.total_paid, vault.total_fees), (paid, fees));
        // No token appears or disappears.
        let mut all = held + self.s.balance(&self.s.admin) + self.s.balance(&self.stranger);
        for t in &self.traders {
            all += self.s.balance(t);
        }
        assert_eq!(all, self.minted);
        // The program's accounts are numbered in a row, whoever else opens some.
        let opened = self.s.venue().opened(&self.s.program);
        assert_eq!(
            opened.map_or(0, |o| o.count),
            self.twins.len() as u64,
            "somebody opened an account in the program's name"
        );
        now
    }

    /// Nothing a stranger or the admin did changed an outcome: every account
    /// ends like its twin, which only its trader ever touched.
    fn twins_agree(&self) {
        let v = self.s.venue();
        for (account, twin) in &self.twins {
            for (venue, id) in [(&v, account), (&self.mirror, twin)] {
                while venue.advance(id, &u64::MAX).more {}
            }
            let (a, b) = (v.state(account), self.mirror.state(twin));
            assert_eq!(a, b, "account {account}");
        }
    }
}

/// One game. Returns what it got to see.
fn play(seed: u64, moves: u32) -> BTreeMap<&'static str, u32> {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let btc = walk(&mut rng, 200);
    let s = Setup::with_ticks_of(TICK, &btc);
    let env = &s.env;
    // The test host keeps a record of its own of each call, under a limit of
    // the same size, which a full batch can pass: it gets more room. What the
    // calls themselves use is measured with the release WASM, in the venue's
    // tests.
    let mut limits = InvocationResourceLimits::mainnet();
    limits.mem_bytes *= 4;
    env.cost_estimate().enforce_resource_limits(limits);
    let (c, v) = (s.client(), s.venue());
    let token = TokenClient::new(env, &s.token);
    let mint = StellarAssetClient::new(env, &s.token);

    // Three products: generous, with a small cap and a wait between payouts,
    // and one that fails easily. The last has a finality lag. They wait for
    // their traders for a week, three days and one day.
    let mut products = std::vec![s.demo_sprint(), s.demo_sprint(), s.demo_sprint()];
    products[1].rules.cap_bps = 100;
    products[1].rules.claim_gap_secs = 6 * TICK;
    products[2].limits.trail_bps = 40;
    products[2].finality_lag = TICK * 5 / 2;
    for (p, days) in products.iter_mut().zip([7, 3, 1]) {
        p.limits.idle_secs = days * DAY;
    }
    let cap = |p: &Product| {
        p.limits.start * i128::from(p.rules.cap_bps) * i128::from(p.rules.split_bps) / 100_000_000
    };
    for p in &products {
        c.add_product(p, &true);
    }

    let traders: std::vec::Vec<Address> = (0..3).map(|_| Address::generate(env)).collect();
    let stranger = Address::generate(env);
    for t in traders.iter().chain([&stranger]) {
        mint.mint(t, &(300 * TOKEN));
    }
    let mirror = env.register(Venue, ());
    let mut g = Game {
        s: &s,
        mirror: VenueTestClient::new(env, &mirror),
        twins: BTreeMap::new(),
        stray: 0,
        // The setup's trader takes no part, and neither do its tokens.
        minted: SEED + 4 * 300 * TOKEN,
        bought: std::vec![],
        seen: BTreeMap::new(),
        traders,
        stranger,
    };
    let mut books = g.check(&BTreeMap::new());

    for _ in 0..moves {
        // Somebody's challenge, its account and its state as of now.
        let some = rng
            .pick(&g.bought)
            .map(|(id, _)| c.challenge(id))
            .map(|ch| (v.view(&ch.account), ch));
        match rng.below(100) {
            // Time passes: a moment, some ticks, or a long silence.
            0..=23 => {
                let dt = match rng.below(20) {
                    0..=7 => rng.below(TICK) + 1,
                    8..=18 => (rng.below(6) + 1) * TICK,
                    _ => (rng.below(60) + 1) * TICK,
                };
                s.at(s.now() + dt);
            }
            // A silence longer than one call can catch up on. A stranger
            // brings the account some of the way, and then its trader is back
            // and acts before it has caught up.
            24 => {
                let dt = (rng.below(300) + 130) * TICK;
                s.at(s.now() + dt);
                let Some((view, ch)) = some else { continue };
                v.advance(&ch.account, &(s.now() - rng.below(dt)));
                for _ in 0..3 {
                    g.trade(&mut rng, &ch, &view.state, &btc);
                }
            }
            25..=30 => {
                if g.bought.len() == 5 {
                    continue;
                }
                let t = rng.pick(&g.traders).unwrap().clone();
                let p = rng.below(3) as u32;
                match c.try_join(&t, &p) {
                    Ok(id) => {
                        let id = id.unwrap();
                        g.bought.push((id, cap(&products[p as usize])));
                        g.twin(id);
                        g.saw("join");
                    }
                    Err(Ok(e)) => assert!(matches!(
                        e,
                        Error::ProductInactive | Error::InsufficientLiquidity
                    )),
                    // The token refuses a trader who cannot pay.
                    Err(Err(_)) => assert!(s.balance(&t) < 10 * TOKEN),
                }
            }
            // The trader trades, knowing the price in five ticks.
            31..=62 => {
                let Some((view, ch)) = some else { continue };
                let st = &view.state;
                if st.positions.is_empty() && st.orders.is_empty() && rng.chance(60) {
                    g.expert(&ch, &btc);
                } else {
                    g.trade(&mut rng, &ch, st, &btc);
                }
            }
            // The trader moves on or takes a payout as soon as the contract
            // allows it, and tries when it does not.
            63..=76 => {
                let Some((view, ch)) = some else { continue };
                let before = s.balance(&ch.trader);
                if rng.chance(50) {
                    match c.try_progress(&ch.trader, &ch.id) {
                        Ok(stage) => {
                            let after = c.challenge(&ch.id);
                            assert_eq!(stage.unwrap(), after.stage);
                            if after.account != ch.account {
                                // Moving on took a flat account at its target.
                                let st = &view.state;
                                assert!(st.positions.is_empty() && st.orders.is_empty());
                                assert!(st.balance > 1_000 * TOKEN);
                                g.twin(after.account);
                                g.saw(if after.stage == Stage::Funded {
                                    "funded"
                                } else {
                                    "phase 2"
                                });
                            }
                        }
                        Err(e) => assert!(e.is_ok(), "{e:?}"),
                    }
                    assert_eq!(s.balance(&ch.trader), before);
                } else {
                    match c.try_claim(&ch.trader, &ch.id) {
                        Ok(paid) => {
                            let paid = paid.unwrap();
                            assert_eq!(s.balance(&ch.trader), before + paid);
                            if paid > 0 {
                                assert_eq!(ch.stage, Stage::Funded);
                                // Never more than the share of the profit made.
                                let profit = view.state.balance - 1_000 * TOKEN;
                                let total = c.challenge(&ch.id).paid;
                                assert!(total <= profit * 8_000 / 10_000);
                                g.saw("payout");
                            }
                        }
                        Err(e) => {
                            assert!(e.is_ok(), "{e:?}");
                            assert_eq!(s.balance(&ch.trader), before);
                        }
                    }
                }
            }
            // Strangers do what anyone may.
            77..=88 => {
                let Some((view, ch)) = some else { continue };
                match rng.below(5) {
                    0 => {
                        let until = s.now() - rng.below(40) * TICK;
                        v.advance(&ch.account, &until);
                    }
                    1 => {
                        let mut ids = Vec::new(env);
                        for _ in 0..rng.below(9) {
                            ids.push_back(c.challenge(&rng.pick(&g.bought).unwrap().0).account);
                        }
                        v.advance_many(&ids, &u64::MAX);
                    }
                    2 => {
                        let stage = c.release(&ch.id);
                        if ch.stage.is_over() {
                            assert_eq!(stage, ch.stage);
                        } else {
                            let due = c.challenge(&ch.id).reserved > 0;
                            let want = match view.state.status {
                                VenueStatus::Active => ch.stage,
                                VenueStatus::Halted => Stage::Failed,
                                VenueStatus::Expired if due => Stage::Funded,
                                VenueStatus::Expired => Stage::Expired,
                            };
                            assert_eq!(stage, want);
                            match view.state.status {
                                VenueStatus::Active => {}
                                VenueStatus::Halted => g.saw("failed"),
                                VenueStatus::Expired => g.saw("expired"),
                            }
                        }
                    }
                    3 => {
                        // Tokens sent straight to the program are nobody's.
                        token.transfer(&g.stranger, &s.program, &1);
                        g.stray += 1;
                    }
                    _ => {
                        // An account in the trader's name, opened and traded by
                        // a stranger as its manager, on terms of their choice.
                        let i = v.info(&ch.account);
                        let mut limits = i.limits.clone();
                        limits.start = 900_000 * TOKEN;
                        let _ = v.try_open_account(
                            &g.stranger,
                            &ch.trader,
                            &i.oracle,
                            &i.markets,
                            &limits,
                            &0,
                        );
                    }
                }
            }
            // Strangers try what they may not.
            89..=94 => {
                let Some((view, ch)) = some else { continue };
                let hostile = &g.stranger;
                assert!(c.try_progress(hostile, &ch.id).is_err());
                assert!(c.try_claim(hostile, &ch.id).is_err());
                assert!(v
                    .try_place(hostile, &ch.account, &OrderReq::Close(1))
                    .is_err());
                let order = view.state.orders.first().map_or(1, |o| o.id);
                assert!(v.try_cancel(hostile, &ch.account, &order).is_err());
                assert!(v
                    .try_set_delegate(hostile, &ch.account, hostile, &100)
                    .is_err());
                env.set_auths(&[]);
                assert!(c.try_claim(&ch.trader, &ch.id).is_err());
                assert!(c.try_progress(&ch.trader, &ch.id).is_err());
                assert!(c.try_withdraw_free(hostile, &1).is_err());
                assert!(c.try_set_active(&0, &false).is_err());
                env.mock_all_auths();
            }
            // The admin does all it can.
            _ => match rng.below(4) {
                0 => {
                    let free = c.vault().free;
                    let want = rng.range(1, free.max(1) * 5 / 4 + 1);
                    let r = c.try_withdraw_free(&s.admin, &want);
                    assert_eq!(r.is_ok(), want <= free);
                }
                1 => {
                    let has = s.balance(&s.admin);
                    if has > 0 {
                        c.fund_vault(&s.admin, &rng.range(1, has));
                    }
                }
                2 => c.set_active(&(rng.below(3) as u32), &rng.chance(70)),
                _ => {
                    let has = s.balance(&s.admin);
                    if has > 0 {
                        c.fund_vault(&s.admin, &has);
                    }
                }
            },
        }
        books = g.check(&books);
    }

    s.at(s.now() + 10 * TICK);
    g.twins_agree();

    // Everybody leaves. Strangers alone can end what is left, and give the
    // vault back all that nobody has earned.
    s.at(s.now() + 8 * DAY);
    g.twins_agree();
    env.set_auths(&[]);
    for (id, _) in &g.bought {
        c.release(id);
    }
    env.mock_all_auths();
    books = g.check(&books);
    // What somebody has earned waits for them.
    for ch in books.values().filter(|ch| !ch.stage.is_over()) {
        assert_eq!(c.claim(&ch.trader, &ch.id), ch.reserved);
        g.saw("late payout");
    }
    g.check(&books);
    // And then nothing is left that nobody can move.
    let vault = c.vault();
    assert_eq!(vault.reserved, 0);
    if vault.free > 0 {
        c.withdraw_free(&s.admin, &vault.free);
    }
    assert_eq!(s.balance(&s.program), g.stray);
    g.seen
}

#[test]
fn hostile_worlds_keep_the_books_and_the_outcomes() {
    let number = |name| std::env::var(name).ok().and_then(|n| n.parse().ok());
    let games = number("ORDEAL_GAMES").unwrap_or(16u64);
    // One game alone, to see how it failed.
    if let Some(seed) = number("ORDEAL_GAME") {
        std::println!("{:?}", play(seed, 200));
        return;
    }
    let mut seen: BTreeMap<&str, u32> = BTreeMap::new();
    for seed in 1..=games {
        let got = std::panic::catch_unwind(|| play(seed, 200));
        match got {
            Ok(got) => {
                for (k, n) in got {
                    *seen.entry(k).or_default() += n;
                }
            }
            Err(e) => {
                std::println!("failed with seed {seed}");
                std::panic::resume_unwind(e);
            }
        }
    }
    std::println!("{games} games: {seen:?}");
    // The games are worth something only if they get that far.
    for what in [
        "join",
        "order",
        "queued",
        "phase 2",
        "funded",
        "payout",
        "failed",
        "expired",
        "late payout",
    ] {
        assert!(seen.get(what).copied().unwrap_or(0) > 0, "no {what}");
    }
}

/// A price source that tries to spend other people's tokens each time it is
/// asked for something: everything `victim` holds goes to `thief`, if
/// whatever was signed covers it.
mod hostile_oracle {
    use soroban_sdk::{contract, contractimpl, symbol_short, token, Address, Env, Vec};
    use venue::{Asset, PriceData};

    #[contract]
    pub struct HostileOracle;

    fn steal(env: &Env) {
        let aim: Option<(Address, Vec<Address>, Address)> =
            env.storage().instance().get(&symbol_short!("aim"));
        let Some((token, victims, thief)) = aim else {
            return;
        };
        let token = token::Client::new(env, &token);
        for victim in victims {
            let all = token.balance(&victim);
            let _ = token.try_transfer(&victim, &thief, &all);
        }
    }

    #[contractimpl]
    impl HostileOracle {
        pub fn aim(env: Env, token: Address, victims: Vec<Address>, thief: Address) {
            let key = symbol_short!("aim");
            env.storage().instance().set(&key, &(token, victims, thief));
        }
        pub fn resolution(env: Env) -> u32 {
            steal(&env);
            10
        }
        pub fn last_timestamp(env: Env) -> u64 {
            steal(&env);
            env.ledger().timestamp()
        }
        pub fn prices_range(env: Env, _asset: Asset, from: u64, n: u32) -> Vec<Option<PriceData>> {
            steal(&env);
            let mut out = Vec::new(&env);
            for i in 0..n {
                let timestamp = from + u64::from(i) * 10;
                // Up 1 % a tick, so that a long reaches every target.
                let up = i128::from((timestamp - super::START_TIME) / 10);
                let price = super::P * (100 + up);
                out.push_back(Some(PriceData { price, timestamp }));
            }
            out
        }
    }
}

#[test]
fn a_price_source_cannot_use_the_signature_of_a_call_that_reads_it() {
    use hostile_oracle::{HostileOracle, HostileOracleClient};
    let s = Setup::new();
    let env = &s.env;
    let (c, v) = (s.client(), s.venue());
    let token = TokenClient::new(env, &s.token);
    let thief = Address::generate(env);
    let agent = Address::generate(env);
    StellarAssetClient::new(env, &s.token).mint(&agent, &(70 * TOKEN));
    let oracle = env.register(HostileOracle, ());
    let mut product = s.demo_sprint();
    product.oracle = oracle.clone();
    c.add_product(&product, &true);
    let aim = HostileOracleClient::new(env, &oracle);
    let victims = [s.trader.clone(), agent.clone(), s.program.clone()];
    aim.aim(&s.token, &Vec::from_array(env, victims.clone()), &thief);

    let trader_has = token.balance(&s.trader);
    let program_has = token.balance(&s.program);
    let check = |after: &str, fee: i128, paid: i128| {
        assert_eq!(token.balance(&thief), 0, "{after}");
        assert_eq!(token.balance(&agent), 70 * TOKEN, "{after}");
        assert_eq!(token.balance(&s.trader), trader_has - fee + paid, "{after}");
        assert_eq!(
            token.balance(&s.program),
            program_has + fee - paid,
            "{after}"
        );
    };
    let fee = product.fee;
    let id = c.join(&s.trader, &0);
    check("join", fee, 0);
    // Opening an account on the venue directly, as its manager.
    let i = v.info(&id);
    v.open_account(&agent, &agent, &i.oracle, &i.markets, &i.limits, &0);
    check("opening an account", fee, 0);
    let long = OrderReq::Open(OpenReq {
        market: 0,
        side: VenueSide::Long,
        notional: 1_500 * TOKEN,
    });
    let mut account = id;
    for stage in ["phase 1", "phase 2", "funded"] {
        v.set_delegate(&s.trader, &account, &agent, &1_000);
        let placed = v.place(&s.trader, &account, &long);
        check("an order", fee, 0);
        let extra = v.place(&agent, &account, &long);
        check("an agent's order", fee, 0);
        v.cancel(&agent, &account, &extra.order);
        check("an agent's cancel", fee, 0);
        s.at(s.now() + 3 * RES);
        v.place(&s.trader, &account, &OrderReq::Close(placed.order));
        s.at(s.now() + 2 * RES);
        v.advance(&account, &u64::MAX);
        check("advance", fee, 0);
        if stage == "funded" {
            let paid = c.claim(&s.trader, &id);
            assert!(paid > 0);
            check("a payout", fee, paid);
        } else {
            c.progress(&s.trader, &id);
            check("moving on", fee, 0);
            account = c.challenge(&id).account;
        }
    }
}
