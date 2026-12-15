extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Events as _, Ledger},
    vec, Address, Env, Event as _,
};
use venue::{
    Asset as VenueAsset, BracketsReq, Limits, MarketSpec, OpenReq, OrderReq, Side, Venue,
    VenueClient,
};

const RES: u64 = 300;
/// A tick time, aligned to the resolution.
const T0: u64 = 1_800_000_000 - 1_800_000_000 % RES;
const TOKEN: i128 = 10_000_000;
const PX: i128 = 100_000 * 100_000_000_000_000; // 100,000 at 14 decimals

// ---- A Reflector-like source: floors off-tick times, publishes late, forgets old ticks ----

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Price(Asset, u64),
    ForgetBefore,
    Published,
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

    pub fn decimals(_env: Env) -> u32 {
        14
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
        env.storage()
            .instance()
            .get(&MockKey::Published)
            .unwrap_or(0)
    }

    /// Drop every tick before `t`, like Reflector's limited history.
    pub fn forget_before(env: Env, t: u64) {
        env.storage().instance().set(&MockKey::ForgetBefore, &t);
    }

    /// Answers any time with the tick it falls in, as Reflector does.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let t = timestamp - timestamp % RES;
        let cut: u64 = env
            .storage()
            .instance()
            .get(&MockKey::ForgetBefore)
            .unwrap_or(0);
        if t < cut || t > Self::last_timestamp(env.clone()) {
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

fn px(k: u64) -> i128 {
    PX + i128::from(k as u32) * 7 * 100_000_000_000_000
}

impl Setup {
    /// Source with BTC prices for ticks 1..n (tick k at T0 + k * RES), all
    /// published; the adapter is created when the source has published tick 0,
    /// so its archive starts at tick 1. ETH is archived too but has no prices.
    fn new(n: u64) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(T0);
        let source = env.register(MockSource, ());
        let src = MockSourceClient::new(&env, &source);
        for k in 1..n {
            src.set(&btc(), &tick(k), &px(k));
        }
        src.publish_until(&T0);
        let adapter = env.register(ReflectorAdapter, (source.clone(), vec![&env, btc(), eth()]));
        src.publish_until(&tick(n - 1));
        Setup {
            env,
            source,
            adapter,
        }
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
    assert_eq!(a.resolution(), RES as u32);
    assert_eq!(a.decimals(), 14);
    assert_eq!(a.source(), s.source);
    assert_eq!(a.assets(), vec![&s.env, btc(), eth()]);
    assert_eq!(a.last_timestamp(), T0, "starts at the source's latest tick");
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
    // ETH has no prices at the source: archived as gaps.
    let v = a.prices_range(&eth(), &tick(1), &10);
    assert_eq!(v.len(), 4);
    assert!(v.iter().all(|p| p.is_none()));
    // Before the archive started: never served.
    assert_eq!(a.price(&btc(), &T0), None);
}

#[test]
fn the_latest_prices_come_newest_first_without_gaps() {
    let s = Setup::new(40);
    let a = s.adapter();
    assert_eq!(a.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(a.assets(), vec![&s.env, btc(), eth()]);
    // Nothing is archived yet.
    assert_eq!(a.prices(&btc(), &5), None);

    // Tick 2 is missing at the source: a gap.
    s.src().set(&btc(), &tick(2), &0);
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
        prices: 15,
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
    s.src().set(&btc(), &tick(5), &1);
    assert_eq!(a.price(&btc(), &tick(5)).unwrap().price, px(5));
}

#[test]
fn a_late_tick_waits_and_a_dropped_tick_is_a_gap_for_everyone() {
    let s = Setup::new(10);
    let a = s.adapter();
    // The source has published only up to tick 3: tick 4 waits, it is not a gap.
    s.src().publish_until(&tick(3));
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.last_timestamp(), tick(3));
    s.src().publish_until(&tick(6));
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.price(&btc(), &tick(4)).unwrap().price, px(4));
    // Ticks 7..9 are dropped by the source before anyone archived them:
    // they become gaps, the same for every later reader.
    s.src().publish_until(&tick(9));
    s.src().forget_before(&tick(8));
    assert_eq!(a.record(&10), 3);
    assert_eq!(a.price(&btc(), &tick(7)), None);
    assert_eq!(a.price(&btc(), &tick(8)).unwrap().price, px(8));
    let v = a.prices_range(&btc(), &tick(6), &4);
    assert_eq!(v.len(), 4);
    assert!(v.get(0).unwrap().is_some() && v.get(1).unwrap().is_none());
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
    .is_err()); // A feed that has published nothing would start the archive at time 0.
    let one = vec![&env, btc()];
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(ReflectorAdapter, (source.clone(), one.clone()));
    }))
    .is_err());
    MockSourceClient::new(&env, &source).publish_until(&T0);
    env.register(ReflectorAdapter, (source.clone(), one));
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
    };
    VenueClient::new(&s.env, venue).open_account(
        &Address::generate(&s.env),
        owner,
        &s.adapter,
        &markets,
        &limits,
        &120,
    )
}

/// Open an account at tick 0, buy at tick 1 with a take profit that tick 20
/// reaches; the source has every tick up to 40. `settle` publishes, archives
/// and advances in its own order; returns the account afterwards.
fn scenario(settle: impl Fn(&Setup, &VenueClient, u64)) -> venue::AccountState {
    let s = Setup::new(41);
    s.src().publish_until(&T0);
    let venue = s.env.register(Venue, ());
    let v = VenueClient::new(&s.env, &venue);
    let owner = Address::generate(&s.env);
    s.env.ledger().set_timestamp(T0 + 200);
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
    let end = T0 + 30 * RES + 120;
    // On time: the source publishes every tick, the keeper archives, one advance.
    let on_time = scenario(|s, v, id| {
        s.src().publish_until(&tick(30));
        s.record_all();
        s.env.ledger().set_timestamp(end);
        assert!(!v.advance(&id, &u64::MAX).more);
    });
    assert_eq!(on_time.cursor, tick(30));
    assert!(on_time.positions.is_empty(), "the take profit closed it");
    let gross = 400 * TOKEN * (px(20) - px(1)) / px(1);
    assert!(on_time.balance > 1_000 * TOKEN && on_time.balance < 1_000 * TOKEN + gross);

    // Late: the source publishes ticks long after the finality lag, and
    // callers advance in between. They are held at the archive's head
    // instead of skipping unpublished ticks.
    let late = scenario(|s, v, id| {
        s.env.ledger().set_timestamp(end);
        for k in [2, 9, 15, 30] {
            v.advance(&id, &u64::MAX);
            assert!(v.state(&id).cursor <= s.adapter().last_timestamp());
            s.src().publish_until(&tick(k));
            s.record_all();
        }
        v.advance(&id, &u64::MAX);
    });
    assert_eq!(late, on_time);

    // Archived on time, then the source forgot everything: nothing changes.
    let forgotten = scenario(|s, v, id| {
        s.src().publish_until(&tick(30));
        s.record_all();
        s.src().forget_before(&tick(10_000));
        s.env.ledger().set_timestamp(end);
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
    s.src().set(&btc(), &tick(10), &(px(10) * 90 / 100));
    s.src().publish_until(&T0);
    let venue = s.env.register(Venue, ());
    let v = VenueClient::new(&s.env, &venue);
    let (oa, ob) = (Address::generate(&s.env), Address::generate(&s.env));
    s.env.ledger().set_timestamp(T0 + 200);
    let (a, b) = (open(&s, &venue, &oa), open(&s, &venue, &ob));
    let buy = OrderReq::Open(OpenReq {
        market: 0,
        side: Side::Long,
        notional: 4_000 * TOKEN,
    });
    v.place(&oa, &a, &buy);
    v.place(&ob, &b, &buy);
    s.src().publish_until(&tick(10));
    assert_eq!(s.adapter().record(&9), 9);
    if !keeper_down {
        s.record_all();
    }
    s.env.ledger().set_timestamp(tick(10) + 120);
    v.advance(&a, &u64::MAX);
    assert!(v.state(&a).cursor <= s.adapter().last_timestamp());
    // The source moves on and forgets tick 10; the keeper comes back.
    s.src().publish_until(&tick(40));
    s.src().forget_before(&tick(11));
    s.env.ledger().set_timestamp(tick(40) + 120);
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

fn release_wasm(name: &str) -> std::vec::Vec<u8> {
    let file = std::format!(
        "{}/../../target/wasm32v1-none/release/{name}.wasm",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read(file).expect("build the contracts first: stellar contract build")
}

/// The testnet path at its worst: release WASMs of the venue and the
/// adapter, three archived markets, five positions with brackets, an
/// account a full MAX_TICKS behind. Also the cost of one full `record`.
#[test]
#[ignore]
fn wasm_adapter_path_fits_the_cpu_budget() {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(T0);
    let xlm = Asset::Other(symbol_short!("XLM"));
    let assets = vec![&env, btc(), eth(), xlm.clone()];
    let source = env.register(MockSource, ());
    let src = MockSourceClient::new(&env, &source);
    let n = u64::from(venue::MAX_TICKS) + 40;
    for k in 1..=n {
        for a in assets.iter() {
            src.set(&a, &tick(k), &px(k % 3));
        }
    }
    src.publish_until(&T0);
    let adapter = env.register(
        release_wasm("reflector_adapter").as_slice(),
        (source.clone(), assets.clone()),
    );
    let a = ReflectorAdapterClient::new(&env, &adapter);
    src.publish_until(&tick(n));

    env.cost_estimate().budget().reset_unlimited();
    assert_eq!(a.record(&MAX_RECORD_TICKS), MAX_RECORD_TICKS);
    let record_cpu = env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("record of {MAX_RECORD_TICKS} ticks x 3 assets: {record_cpu} CPU instructions");
    assert!(record_cpu < 100_000_000, "{record_cpu}");
    while a.record(&MAX_RECORD_TICKS) > 0 {}

    let venue = env.register(release_wasm("venue").as_slice(), ());
    let v = VenueClient::new(&env, &venue);
    let owner = Address::generate(&env);
    env.ledger().set_timestamp(T0 + 200);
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
    };
    let id = v.open_account(
        &Address::generate(&env),
        &owner,
        &adapter,
        &markets,
        &limits,
        &120,
    );
    for i in 0..5u32 {
        v.place(
            &owner,
            &id,
            &OrderReq::Open(OpenReq {
                market: i % 3,
                side: if i % 2 == 0 { Side::Long } else { Side::Short },
                notional: 100 * TOKEN,
            }),
        );
    }
    env.ledger().set_timestamp(tick(1) + 200);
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
    env.ledger().set_timestamp(tick(n) + 200);
    env.cost_estimate().budget().reset_unlimited();
    let r = v.advance(&id, &u64::MAX);
    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    std::println!(
        "advance of {} ticks through the adapter: {cpu} CPU instructions",
        r.ticks
    );
    assert_eq!(r.ticks, venue::MAX_TICKS);
    assert!(cpu < 150_000_000, "{cpu}");
}
