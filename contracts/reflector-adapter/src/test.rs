extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{
        cost_estimate::{InvocationResourceLimits, NetworkInvocationResourceLimits},
        Address as _, Events as _, Ledger,
    },
    vec, Address, Env, Event as _,
};
use venue::{
    Asset as VenueAsset, BracketsReq, Limits, MarketSpec, OpenReq, OrderReq, Side, Venue,
    VenueClient,
};

const RES: u64 = 300;
/// A tick time, aligned to the resolution.
const T0: u64 = 1_800_000_000 - 1_800_000_000 % RES;
/// As in config/products.toml: a price is final a minute after its window.
const LAG: u64 = RES + 60;
const TOKEN: i128 = 10_000_000;
const PX: i128 = 100_000 * 100_000_000_000_000; // 100,000 at 14 decimals

// ---- A Reflector-like source: a tick's price averages the window that ends with it; it
// floors off-tick times, publishes late, forgets old ticks, and can break in several ways ----

/// What is wrong with the source.
#[contracttype]
#[derive(Clone, Copy, PartialEq)]
#[repr(u32)]
pub enum Fault {
    None = 0,
    /// `price` fails for every asset.
    Prices = 1,
    /// `price` fails for ETH only.
    OneAsset = 2,
    /// `last_timestamp` fails.
    Clock = 3,
    /// Its prices have other decimals than before.
    Decimals = 4,
    /// It says it has published ticks that are still to come.
    Future = 5,
}

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Price(Asset, u64),
    ForgetBefore,
    Published,
    Fault,
}

fn fault(env: &Env) -> Fault {
    let f = env.storage().instance().get(&MockKey::Fault);
    f.unwrap_or(Fault::None)
}

#[contract]
pub struct MockSource;

#[contractimpl]
impl MockSource {
    pub fn base(_env: Env) -> Asset {
        Asset::Other(symbol_short!("USD"))
    }

    pub fn resolution(_env: Env) -> u32 {
        RES as u32
    }

    pub fn decimals(env: Env) -> u32 {
        if fault(&env) == Fault::Decimals {
            return 7;
        }
        14
    }

    pub fn break_it(env: Env, how: Fault) {
        env.storage().instance().set(&MockKey::Fault, &how);
    }

    pub fn set(env: Env, asset: Asset, t: u64, price: i128) {
        env.storage()
            .persistent()
            .set(&MockKey::Price(asset, t), &price);
    }

    /// The latest tick it has published; later ticks have no price yet.
    pub fn publish_until(env: Env, t: u64) {
        env.storage().instance().set(&MockKey::Published, &t);
    }

    pub fn last_timestamp(env: Env) -> u64 {
        match fault(&env) {
            Fault::Clock => panic!(),
            Fault::Future => env.ledger().timestamp() + 1_000 * RES,
            _ => env
                .storage()
                .instance()
                .get(&MockKey::Published)
                .unwrap_or(0),
        }
    }

    /// Drop every tick before `t`, like Reflector's limited history.
    pub fn forget_before(env: Env, t: u64) {
        env.storage().instance().set(&MockKey::ForgetBefore, &t);
    }

    /// Answers any time with the tick it falls in, as Reflector does.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let broken = fault(&env);
        if broken == Fault::Prices || (broken == Fault::OneAsset && asset == eth()) {
            panic!();
        }
        let t = timestamp - timestamp % RES;
        let cut: u64 = env
            .storage()
            .instance()
            .get(&MockKey::ForgetBefore)
            .unwrap_or(0);
        let published: u64 = env
            .storage()
            .instance()
            .get(&MockKey::Published)
            .unwrap_or(0);
        if t < cut || t > published {
            return None;
        }
        let price = env.storage().persistent().get(&MockKey::Price(asset, t))?;
        Some(PriceData {
            price,
            timestamp: t,
        })
    }
}

struct Setup {
    env: Env,
    source: Address,
    adapter: Address,
}

fn btc() -> Asset {
    Asset::Other(symbol_short!("BTC"))
}

fn eth() -> Asset {
    Asset::Other(symbol_short!("ETH"))
}

fn tick(k: u64) -> u64 {
    T0 + k * RES
}

/// The average price of window `k`, `[tick(k), tick(k + 1))`.
fn px(k: u64) -> i128 {
    PX + i128::from(k as u32) * 7 * 100_000_000_000_000
}

impl Setup {
    /// Source with prices for windows 1..n, all published; the adapter is
    /// created when the source has published window 0, so its archive starts
    /// with window 1.
    fn new(n: u64) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(tick(1));
        let source = env.register(MockSource, ());
        let src = MockSourceClient::new(&env, &source);
        src.publish_until(&tick(1));
        let adapter = env.register(ReflectorAdapter, (source.clone(), vec![&env, btc(), eth()]));
        let s = Setup {
            env,
            source,
            adapter,
        };
        for k in 1..n {
            s.set(k, px(k));
        }
        s.publish(n - 1);
        s
    }

    /// The source's price of both assets for window `k`, which it publishes as
    /// the window ends.
    fn set(&self, k: u64, price: i128) {
        self.src().set(&btc(), &tick(k + 1), &price);
        self.set_eth(k, price);
    }

    fn set_eth(&self, k: u64, price: i128) {
        self.src().set(&eth(), &tick(k + 1), &price);
    }

    /// The source has published window `k` and no later one; it is at least that late.
    fn publish(&self, k: u64) {
        self.src().publish_until(&tick(k + 1));
        if self.env.ledger().timestamp() < tick(k + 1) {
            self.at(tick(k + 1));
        }
    }

    /// The source has dropped every window before `k`.
    fn forget_before(&self, k: u64) {
        self.src().forget_before(&tick(k + 1));
    }

    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }

    fn adapter(&self) -> ReflectorAdapterClient<'_> {
        ReflectorAdapterClient::new(&self.env, &self.adapter)
    }

    fn src(&self) -> MockSourceClient<'_> {
        MockSourceClient::new(&self.env, &self.source)
    }

    /// Record until the archive reaches the source's latest tick.
    fn record_all(&self) {
        while self.adapter().record(&MAX_RECORD_TICKS) > 0 {}
    }
}

#[test]
fn reads_come_only_from_the_archive_up_to_its_head() {
    let s = Setup::new(10);
    let a = s.adapter();
    s.set_eth(2, 0);
    assert_eq!(a.resolution(), RES as u32);
    assert_eq!(a.decimals(), 14);
    assert_eq!(a.source(), s.source);
    assert_eq!(a.assets(), vec![&s.env, btc(), eth()]);
    assert_eq!(a.last_timestamp(), T0, "the source's latest window");
    // The source has tick 3, but it is not archived yet: no price, and
    // prices_range stops at the head.
    assert_eq!(a.price(&btc(), &tick(3)), None);
    assert_eq!(a.prices_range(&btc(), &tick(1), &5).len(), 0);

    assert_eq!(a.record(&4), 4);
    assert_eq!(a.last_timestamp(), tick(4));
    assert_eq!(
        a.price(&btc(), &tick(3)),
        Some(PriceData {
            price: px(3),
            timestamp: tick(3)
        })
    );
    assert_eq!(a.lastprice(&btc()).unwrap().price, px(4));
    // Off-tick times have no price (the source would answer with tick 3).
    assert_eq!(a.price(&btc(), &(tick(3) + 1)), None);
    // Shorter list: ticks after the head are not archived yet.
    let v = a.prices_range(&btc(), &tick(1), &10);
    assert_eq!(v.len(), 4);
    assert!(v.iter().all(|p| p.is_some()));
    // ETH has no price for tick 2 at the source: a gap of ETH only.
    let v = a.prices_range(&eth(), &tick(1), &10);
    let there: std::vec::Vec<bool> = v.iter().map(|p| p.is_some()).collect();
    assert_eq!(there, [true, false, true, true]);
    // Before the archive started: never served.
    assert_eq!(a.price(&btc(), &T0), None);
}

#[test]
fn the_latest_prices_come_newest_first_without_gaps() {
    let s = Setup::new(40);
    let a = s.adapter();
    for k in 1..40 {
        s.set_eth(k, 0);
    }
    assert_eq!(a.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(a.assets(), vec![&s.env, btc(), eth()]);
    // Nothing is archived yet.
    assert_eq!(a.prices(&btc(), &5), None);

    // Tick 2 is missing at the source: a gap.
    s.set(2, 0);
    a.record(&4);
    let times = |n: u32| -> std::vec::Vec<u64> {
        let got = a.prices(&btc(), &n).unwrap();
        for p in got.iter() {
            assert_eq!(a.price(&btc(), &p.timestamp), Some(p));
        }
        got.iter().map(|p| p.timestamp).collect()
    };
    assert_eq!(times(1), [tick(4)]);
    assert_eq!(times(3), [tick(4), tick(3)]);
    assert_eq!(times(10), [tick(4), tick(3), tick(1)]);
    assert_eq!(a.prices(&btc(), &0), None);
    // An asset without prices, and one that is not archived.
    assert_eq!(a.prices(&eth(), &5), None);
    assert_eq!(a.prices(&Asset::Other(symbol_short!("DOGE")), &5), None);

    // Across two archive entries, and never more than the cap.
    s.record_all();
    let all = times(u32::MAX);
    assert_eq!(all.len() as u32, MAX_RANGE);
    assert_eq!(all[0], a.last_timestamp());
    assert!(all.windows(2).all(|w| w[0] == w[1] + RES));
}

#[test]
fn record_is_in_order_capped_and_stops_at_what_the_source_published() {
    let s = Setup::new(80);
    let a = s.adapter();
    assert_eq!(a.record(&1_000), MAX_RECORD_TICKS, "capped per call");
    assert_eq!(a.last_timestamp(), tick(32));
    assert_eq!(a.record(&MAX_RECORD_TICKS), MAX_RECORD_TICKS);
    // The call that reaches the source's latest tick publishes one event.
    assert_eq!(a.record(&100), 15);
    let ev = Archived {
        from: tick(65),
        to: tick(79),
        prices: 30,
    };
    assert_eq!(
        s.env.events().all().events().last().unwrap(),
        &ev.to_xdr(&s.env, &s.adapter)
    );
    assert_eq!(a.last_timestamp(), tick(79));
    assert_eq!(a.record(&5), 0, "nothing published after tick 79");
    // Long ranges come back in pieces of MAX_RANGE.
    let v = a.prices_range(&btc(), &tick(1), &100);
    assert_eq!(v.len(), MAX_RANGE);
    assert_eq!(v.get(31).unwrap().unwrap().price, px(32));
    // A later change at the source does not change an archived price.
    s.set(5, 1);
    assert_eq!(a.price(&btc(), &tick(5)).unwrap().price, px(5));
}

#[test]
fn a_late_tick_waits_and_a_dropped_tick_is_a_gap_for_everyone() {
    let s = Setup::new(10);
    let a = s.adapter();
    // The source has published only up to tick 3: tick 4 waits, it is not a gap.
    s.publish(3);
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.last_timestamp(), tick(3));
    s.publish(6);
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.price(&btc(), &tick(4)).unwrap().price, px(4));
    // Ticks 7..9 are dropped by the source before anyone archived them:
    // they become gaps, the same for every later reader.
    s.publish(9);
    s.forget_before(8);
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.price(&btc(), &tick(7)), None);
    assert_eq!(a.price(&btc(), &tick(8)).unwrap().price, px(8));
    let v = a.prices_range(&btc(), &tick(6), &4);
    assert_eq!(v.len(), 4);
    assert!(v.get(0).unwrap().is_some() && v.get(1).unwrap().is_none());
}

/// The feed's price of a tick averages the trades of the window that ends with
/// it. It is served under the tick at which that window began.
#[test]
fn a_price_is_served_at_the_start_of_the_window_it_averages() {
    let s = Setup::new(10);
    s.record_all();
    let a = s.adapter();
    let between_4_and_5 = s.src().price(&btc(), &tick(5)).unwrap().price;
    assert_eq!(a.price(&btc(), &tick(4)).unwrap().price, between_4_and_5);
    assert_eq!(s.src().last_timestamp(), tick(10));
    assert_eq!(a.last_timestamp(), tick(9));
}

/// A feed that fails makes no gaps: the archive waits, and goes on where it
/// was once the feed is back.
#[test]
fn a_feed_that_fails_is_waited_for() {
    for how in [Fault::Prices, Fault::Clock, Fault::Decimals, Fault::Future] {
        let s = Setup::new(10);
        let a = s.adapter();
        assert_eq!(a.record(&4), 4);
        s.src().break_it(&how);
        assert_eq!(a.record(&10), 0);
        // Until just before the next tick is given up.
        s.at(tick(6) + GIVE_UP_SECS - 1);
        assert_eq!(a.record(&10), 0);
        assert_eq!(a.last_timestamp(), tick(4));
        s.src().break_it(&Fault::None);
        assert_eq!(a.record(&10), 5);
        for k in 1..10 {
            assert_eq!(a.price(&btc(), &tick(k)).unwrap().price, px(k));
        }
    }
}

/// One asset whose price cannot be read is a gap of that asset. It holds up the
/// others by one tick, not more.
#[test]
fn one_asset_that_fails_is_a_gap_once_the_feed_has_gone_on() {
    let s = Setup::new(10);
    let a = s.adapter();
    assert_eq!(a.record(&3), 3);
    s.src().break_it(&Fault::OneAsset);
    assert_eq!(a.record(&10), 5, "all but the feed's latest");
    assert_eq!(a.price(&eth(), &tick(3)).unwrap().price, px(3));
    assert_eq!(a.price(&eth(), &tick(4)), None);
    assert_eq!(a.price(&btc(), &tick(8)).unwrap().price, px(8));
    s.set(10, px(10));
    s.publish(10);
    assert_eq!(a.record(&10), 1);
    assert_eq!(a.price(&btc(), &tick(9)).unwrap().price, px(9));
}

/// A feed may publish its assets one after the other. Whoever archives in
/// between must not make a gap of a price that is about to come: they would
/// choose what an account sees of, say, a crash.
#[test]
fn nobody_makes_a_gap_of_a_price_that_is_on_its_way() {
    let s = Setup::new(5);
    let a = s.adapter();
    assert_eq!(a.record(&10), 4);
    s.src().set(&btc(), &tick(6), &px(5));
    s.publish(5);
    assert_eq!(a.record(&10), 0, "ETH's price is not there yet");
    assert_eq!(a.last_timestamp(), tick(4));
    assert_eq!(a.price(&btc(), &tick(5)), None);
    s.set_eth(5, px(5));
    assert_eq!(a.record(&10), 1);
    for asset in [btc(), eth()] {
        assert_eq!(a.price(&asset, &tick(5)).unwrap().price, px(5));
    }
    // One that does not come by the next tick is a gap.
    s.src().set(&btc(), &tick(7), &px(6));
    s.publish(6);
    assert_eq!(a.record(&10), 0);
    s.set(7, px(7));
    s.publish(7);
    assert_eq!(a.record(&10), 2);
    assert_eq!(a.price(&btc(), &tick(6)).unwrap().price, px(6));
    assert_eq!(a.price(&eth(), &tick(6)), None);
    assert_eq!(a.price(&eth(), &tick(7)).unwrap().price, px(7));
}

/// If a feed never comes back, the archive goes on without it after a while,
/// tick by tick, with gaps. Nothing it has is asked for or changed any more.
#[test]
fn a_feed_that_is_gone_for_good_does_not_stop_the_archive() {
    for how in [Fault::Prices, Fault::Clock, Fault::Decimals, Fault::Future] {
        let s = Setup::new(10);
        let a = s.adapter();
        assert_eq!(a.record(&4), 4);
        s.src().break_it(&how);
        s.at(tick(6) + GIVE_UP_SECS);
        assert_eq!(a.record(&10), 1, "tick 5, whose window ended at tick 6");
        assert_eq!(a.price(&btc(), &tick(5)), None);
        assert_eq!(a.record(&10), 0);
        s.at(tick(1_000) + GIVE_UP_SECS);
        while a.record(&MAX_RECORD_TICKS) > 0 {}
        assert_eq!(a.last_timestamp(), tick(999));
        assert_eq!(a.price(&btc(), &tick(4)).unwrap().price, px(4));
    }
    // A keeper that was away as long finds gaps too, and then today's prices.
    let s = Setup::new(1_000);
    let a = s.adapter();
    s.at(tick(901) + GIVE_UP_SECS);
    while a.record(&MAX_RECORD_TICKS) > 0 {}
    assert_eq!(a.last_timestamp(), tick(999));
    assert_eq!(a.price(&btc(), &tick(900)), None);
    assert_eq!(a.price(&btc(), &tick(901)).unwrap().price, px(901));
}

#[test]
fn constructor_checks_its_assets() {
    let env = Env::default();
    let source = env.register(MockSource, ());
    let none: Vec<Asset> = vec![&env];
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(ReflectorAdapter, (source.clone(), none.clone()));
    }))
    .is_err());
    let mut many = vec![&env];
    for _ in 0..=MAX_ASSETS {
        many.push_back(btc());
    }
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(ReflectorAdapter, (source.clone(), many.clone()));
    }))
    .is_err());
    let one = vec![&env, btc()];
    let refused = |why: &str| {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(ReflectorAdapter, (source.clone(), one.clone()));
        }));
        assert!(r.is_err(), "{why}");
    };
    let src = MockSourceClient::new(&env, &source);
    env.ledger().set_timestamp(T0);
    refused("a feed that has published nothing: the archive would start at time 0");
    src.publish_until(&tick(1));
    refused("a feed that has published a time to come");
    src.publish_until(&T0);
    let adapter = env.register(ReflectorAdapter, (source.clone(), one.clone()));
    let a = ReflectorAdapterClient::new(&env, &adapter);
    assert_eq!(a.last_timestamp(), T0 - RES);
}

// ---- The venue priced through the adapter ----

fn open(s: &Setup, venue: &Address, owner: &Address) -> u64 {
    let markets = vec![
        &s.env,
        MarketSpec {
            asset: VenueAsset::Other(symbol_short!("BTC")),
            leverage: 5,
        },
    ];
    let limits = Limits {
        start: 1_000 * TOKEN,
        daily_bps: 300,
        trail_bps: 200,
        fee_ppm: 450,
        max_positions: 5,
        max_fill_delay_ticks: 3,
        idle_secs: 0,
    };
    VenueClient::new(&s.env, venue).open_account(
        &Address::generate(&s.env),
        owner,
        &s.adapter,
        &markets,
        &limits,
        &LAG,
    )
}

/// Open an account during window 1, buy at window 2 with a take profit that
/// window 20 reaches; the source will have every window up to 40. `settle`
/// publishes, archives and advances in its own order; returns the account
/// afterwards.
fn scenario(settle: impl Fn(&Setup, &VenueClient, u64)) -> venue::AccountState {
    let s = Setup::new(41);
    s.publish(0);
    let venue = s.env.register(Venue, ());
    let v = VenueClient::new(&s.env, &venue);
    let owner = Address::generate(&s.env);
    s.at(tick(1) + 200);
    let id = open(&s, &venue, &owner);
    let buy = OrderReq::Open(OpenReq {
        market: 0,
        side: Side::Long,
        notional: 400 * TOKEN,
    });
    let entry = v.place(&owner, &id, &buy).order;
    let tp = OrderReq::Brackets(BracketsReq {
        position: entry,
        stop_loss: None,
        take_profit: Some(px(20)),
    });
    v.place(&owner, &id, &tp);
    settle(&s, &v, id);
    v.state(&id)
}

#[test]
fn venue_outcome_does_not_depend_on_when_the_feed_publishes_or_is_archived() {
    let end = tick(30) + LAG;
    // On time: the source publishes every tick, the keeper archives, one advance.
    let on_time = scenario(|s, v, id| {
        s.publish(30);
        s.record_all();
        s.at(end);
        assert!(!v.advance(&id, &u64::MAX).more);
    });
    assert_eq!(on_time.cursor, tick(30));
    assert!(on_time.positions.is_empty(), "the take profit closed it");
    let gross = 400 * TOKEN * (px(20) - px(2)) / px(2);
    assert!(on_time.balance > 1_000 * TOKEN && on_time.balance < 1_000 * TOKEN + gross);

    // Late: the source publishes ticks long after the finality lag, and
    // callers advance in between. They are held at the archive's head
    // instead of skipping unpublished ticks.
    let late = scenario(|s, v, id| {
        s.at(end);
        for k in [2, 9, 15, 30] {
            v.advance(&id, &u64::MAX);
            assert!(v.state(&id).cursor <= s.adapter().last_timestamp().max(tick(1)));
            s.publish(k);
            s.record_all();
        }
        v.advance(&id, &u64::MAX);
    });
    assert_eq!(late, on_time);

    // Archived on time, then the source forgot everything: nothing changes.
    let forgotten = scenario(|s, v, id| {
        s.publish(30);
        s.record_all();
        s.forget_before(10_000);
        s.at(end);
        v.advance(&id, &u64::MAX);
    });
    assert_eq!(forgotten, on_time);
}

/// Two accounts with the same orders; BTC falls 10 % at tick 10 only, which
/// breaks a 4x long's daily floor. The archive has ticks 1..9 when account A
/// is advanced, while the source still holds tick 10. If the keeper is down
/// until the source forgets tick 10, tick 10 is a gap for both accounts:
/// A was held at the archive's head, so it cannot have seen the crash that B
/// misses. Returns both accounts at the end.
fn crash(keeper_down: bool) -> (venue::AccountState, venue::AccountState) {
    let s = Setup::new(41);
    s.set(10, px(10) * 90 / 100);
    s.publish(0);
    let venue = s.env.register(Venue, ());
    let v = VenueClient::new(&s.env, &venue);
    let (oa, ob) = (Address::generate(&s.env), Address::generate(&s.env));
    s.at(tick(1) + 200);
    let (a, b) = (open(&s, &venue, &oa), open(&s, &venue, &ob));
    let buy = OrderReq::Open(OpenReq {
        market: 0,
        side: Side::Long,
        notional: 4_000 * TOKEN,
    });
    v.place(&oa, &a, &buy);
    v.place(&ob, &b, &buy);
    s.publish(10);
    assert_eq!(s.adapter().record(&9), 9);
    if !keeper_down {
        s.record_all();
    }
    s.at(tick(10) + LAG);
    v.advance(&a, &u64::MAX);
    assert!(v.state(&a).cursor <= s.adapter().last_timestamp());
    // The source moves on and forgets tick 10; the keeper comes back.
    s.publish(40);
    s.forget_before(11);
    s.at(tick(40) + LAG);
    s.record_all();
    assert_eq!(s.adapter().last_timestamp(), tick(40));
    assert_eq!(s.adapter().price(&btc(), &tick(10)).is_none(), keeper_down);
    v.advance(&a, &u64::MAX);
    v.advance(&b, &u64::MAX);
    (v.state(&a), v.state(&b))
}

/// A tick archived too late is a gap for every account, never a price for
/// some and a gap for others, so when an account is advanced cannot change
/// its outcome.
#[test]
fn an_archive_hole_is_the_same_for_every_account() {
    let (a, b) = crash(true);
    assert_eq!(a, b);
    assert_eq!(a.status, venue::Status::Active, "tick 10 is a gap for both");
    // Archived in time, the crash halts both.
    let (a, b) = crash(false);
    assert_eq!(a, b);
    assert_eq!(a.status, venue::Status::Halted);
}

/// When the feed is gone for good, anyone can take the archive past it, and a
/// trader gets out of their position at the last price there was.
#[test]
fn a_feed_that_is_gone_for_good_keeps_nobody_in() {
    for how in [Fault::Prices, Fault::Clock, Fault::Decimals, Fault::Future] {
        let s = Setup::new(10);
        s.publish(0);
        let venue = s.env.register(Venue, ());
        let v = VenueClient::new(&s.env, &venue);
        let owner = Address::generate(&s.env);
        s.at(tick(1) + 200);
        let id = open(&s, &venue, &owner);
        let buy = OrderReq::Open(OpenReq {
            market: 0,
            side: Side::Long,
            notional: 100 * TOKEN,
        });
        let position = v.place(&owner, &id, &buy).order;
        s.publish(9);
        s.record_all();
        let last = s.adapter().last_timestamp();
        s.src().break_it(&how);

        // Its trader closes a day after the last price, and nothing can be
        // known about that tick until the feed is given up two days later.
        s.at(last + 86_400);
        v.place(&owner, &id, &OrderReq::Close(position));
        while v.advance(&id, &u64::MAX).more {}
        assert_eq!(v.state(&id).cursor, last);
        s.at(last + 86_400 + GIVE_UP_SECS + 2 * RES);
        s.record_all();
        while v.advance(&id, &u64::MAX).more {}
        let st = v.state(&id);
        assert!(st.positions.is_empty() && st.orders.is_empty());
        let exit = s.adapter().price(&btc(), &last).unwrap().price;
        let gain = 100 * TOKEN * (exit - px(2)) / px(2);
        assert_eq!(st.balance, 1_000 * TOKEN + gain - 2 * 450_000);
    }
}

/// On a random walk, a bot that sees only past trades must not make money.
/// It looks at the last trade seconds before a tick, and buys or sells if that
/// is well away from the average of the window that is about to end.
#[test]
fn past_trades_do_not_tell_the_fill_price() {
    const LAST: u64 = 288; // a day
    let (mut seed, mut last) = (1u64, PX);
    // One trade a minute, up to 0.15 % from the last one.
    let trades: std::vec::Vec<i128> = (0..(LAST + 4) * 5)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            last += last * (i128::from(seed % 301) - 150) / 100_000;
            last
        })
        .collect();
    let average = |k: u64| trades[k as usize * 5..][..5].iter().sum::<i128>() / 5;

    let s = Setup::new(1);
    let owner = Address::generate(&s.env);
    let venue = s.env.register(Venue, ());
    let v = VenueClient::new(&s.env, &venue);
    let account = open(&s, &venue, &owner);
    let publish = |k: u64| {
        s.set(k, average(k));
        s.publish(k);
        s.record_all();
    };
    // Order ids run 1, 2, ...; a position has the id of its order.
    let mut orders = 0u32;
    let mut held: Option<(u32, u64)> = None;
    for k in 2..=LAST {
        s.at(tick(k) - 5);
        publish(k - 2);
        // A position can be closed once its fill is final.
        if let Some((position, from)) = held {
            if tick(from) + LAG <= tick(k) - 5 {
                v.place(&owner, &account, &OrderReq::Close(position));
                orders += 1;
                held = None;
            }
            continue;
        }
        let (now, known) = (trades[k as usize * 5 - 1], average(k - 1));
        let ahead = (now - known) * 10_000 / known;
        if k + 4 < LAST && ahead.abs() >= 15 {
            let side = if ahead > 0 { Side::Long } else { Side::Short };
            let notional = 300 * TOKEN;
            let req = OpenReq {
                market: 0,
                side,
                notional,
            };
            v.place(&owner, &account, &OrderReq::Open(req));
            orders += 1;
            held = Some((orders, k));
        }
    }
    for k in LAST - 1..=LAST + 2 {
        publish(k);
    }
    s.at(tick(LAST + 2) + LAG);
    while v.advance(&account, &u64::MAX).more {}
    let st = v.state(&account);
    assert_eq!((st.positions.len(), st.orders.len()), (0, 0));
    assert!(orders > 40, "{orders} orders");
    let made = st.balance - 1_000 * TOKEN;
    assert!(
        made <= 0,
        "{made} of {} in a day, from past trades alone",
        1_000 * TOKEN
    );
}

fn release_wasm(name: &str) -> std::vec::Vec<u8> {
    let file = std::format!(
        "{}/../../target/wasm32v1-none/release/{name}.wasm",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read(file).expect("build the contracts first: stellar contract build")
}

/// What the last call used of what the network gives one transaction. The test
/// library refuses any call that goes over (mainnet's limits, which testnet
/// has too); here half of each stays free.
fn half_is_free(env: &Env, what: &str) {
    let used = env.cost_estimate().resources();
    let max = InvocationResourceLimits::mainnet();
    let read = used.disk_read_entries + used.memory_read_entries;
    std::println!(
        "{what}: {} CPU instructions, {} bytes of memory, {read} entries read, {} written ({} bytes), {} bytes of events",
        used.instructions,
        used.mem_bytes,
        used.write_entries,
        used.write_bytes,
        used.contract_events_size_bytes
    );
    let half = [
        (used.instructions as u64, max.instructions as u64),
        (used.mem_bytes as u64, max.mem_bytes as u64),
        (read.into(), max.ledger_entries.into()),
        (used.write_entries.into(), max.write_entries.into()),
        (used.write_bytes.into(), max.write_bytes.into()),
        (
            used.contract_events_size_bytes.into(),
            max.contract_events_size_bytes.into(),
        ),
    ];
    for (used, max) in half {
        assert!(used * 2 < max, "{what}: {used} of {max}");
    }
}

/// The testnet path at its worst: release WASMs of the venue and the
/// adapter, the plans' four markets, five positions with brackets, an
/// account a full MAX_TICKS behind. Also one full `record`.
#[test]
#[ignore]
fn wasm_adapter_path_fits_the_networks_limits() {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(tick(1));
    let sol = Asset::Other(symbol_short!("SOL"));
    let xlm = Asset::Other(symbol_short!("XLM"));
    let assets = vec![&env, btc(), eth(), sol, xlm];
    let source = env.register(MockSource, ());
    let src = MockSourceClient::new(&env, &source);
    let n = u64::from(venue::MAX_TICKS) + 40;
    for k in 1..=n {
        for a in assets.iter() {
            src.set(&a, &tick(k), &px(k % 3));
        }
    }
    src.publish_until(&tick(1));
    let adapter = env.register(
        release_wasm("reflector_adapter").as_slice(),
        (source.clone(), assets.clone()),
    );
    let a = ReflectorAdapterClient::new(&env, &adapter);
    src.publish_until(&tick(n));
    env.ledger().set_timestamp(tick(n));

    env.cost_estimate().budget().reset_unlimited();
    assert_eq!(a.record(&MAX_RECORD_TICKS), MAX_RECORD_TICKS);
    half_is_free(&env, "record of 32 ticks x 4 assets");
    while a.record(&MAX_RECORD_TICKS) > 0 {}

    let venue = env.register(release_wasm("venue").as_slice(), ());
    let v = VenueClient::new(&env, &venue);
    let owner = Address::generate(&env);
    env.ledger().set_timestamp(tick(1) + 200);
    let markets = vec![
        &env,
        MarketSpec {
            asset: VenueAsset::Other(symbol_short!("BTC")),
            leverage: 5,
        },
        MarketSpec {
            asset: VenueAsset::Other(symbol_short!("ETH")),
            leverage: 5,
        },
        MarketSpec {
            asset: VenueAsset::Other(symbol_short!("SOL")),
            leverage: 5,
        },
        MarketSpec {
            asset: VenueAsset::Other(symbol_short!("XLM")),
            leverage: 5,
        },
    ];
    let limits = Limits {
        start: 1_000 * TOKEN,
        daily_bps: 5_000,
        trail_bps: 5_000,
        fee_ppm: 450,
        max_positions: 5,
        max_fill_delay_ticks: 3,
        idle_secs: 0,
    };
    let id = v.open_account(
        &Address::generate(&env),
        &owner,
        &adapter,
        &markets,
        &limits,
        &LAG,
    );
    for i in 0..5u32 {
        v.place(
            &owner,
            &id,
            &OrderReq::Open(OpenReq {
                market: i % 4,
                side: if i % 2 == 0 { Side::Long } else { Side::Short },
                notional: 100 * TOKEN,
            }),
        );
    }
    env.ledger().set_timestamp(tick(2) + LAG);
    v.advance(&id, &u64::MAX);
    for k in 0..5u32 {
        let p = v.state(&id).positions.get(k).unwrap();
        // Never triggered: far below a long, far above a short.
        let (sl, tp) = if p.side == Side::Long {
            (PX / 10, PX * 10)
        } else {
            (PX * 10, PX / 10)
        };
        let position = p.id;
        v.place(
            &owner,
            &id,
            &OrderReq::Brackets(BracketsReq {
                position,
                stop_loss: Some(sl),
                take_profit: Some(tp),
            }),
        );
    }
    let st = v.state(&id);
    assert_eq!((st.positions.len(), st.orders.len()), (5, 5));
    env.ledger().set_timestamp(tick(n - 1) + LAG);
    env.cost_estimate().budget().reset_unlimited();
    let r = v.advance(&id, &u64::MAX);
    half_is_free(&env, "advance of 128 ticks through the adapter");
    assert_eq!(r.ticks, venue::MAX_TICKS);
}
