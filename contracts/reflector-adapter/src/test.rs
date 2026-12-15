extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    vec, Address, Env,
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

// ---- A Reflector-like source: floors off-tick times, forgets old ticks ----

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Price(Asset, u64),
    ForgetBefore,
}

#[contract]
pub struct MockSource;

#[contractimpl]
impl MockSource {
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
        if t < cut {
            return None;
        }
        let price = env.storage().persistent().get(&MockKey::Price(asset, t))?;
        Some(PriceData {
            price,
            timestamp: t,
        })
    }

    pub fn lastprice(_env: Env, _asset: Asset) -> Option<PriceData> {
        None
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

impl Setup {
    /// Source with BTC prices for ticks 0..n (tick k at T0 + k * RES).
    fn new(n: u64) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(T0);
        let source = env.register(MockSource, ());
        let src = MockSourceClient::new(&env, &source);
        for k in 0..n {
            src.set(
                &btc(),
                &(T0 + k * RES),
                &(PX + i128::from(k as u32) * 7 * 100_000_000_000_000),
            );
        }
        let adapter = env.register(ReflectorAdapter, (source.clone(),));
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

    fn px(k: u64) -> i128 {
        PX + i128::from(k as u32) * 7 * 100_000_000_000_000
    }

    fn record_all(&self, n: u64) {
        for k in 0..n {
            self.adapter()
                .record(&vec![&self.env, btc()], &(T0 + k * RES));
        }
    }
}

#[test]
fn reads_follow_the_source_and_only_exact_ticks_count() {
    let s = Setup::new(10);
    let a = s.adapter();
    assert_eq!(a.resolution(), RES as u32);
    assert_eq!(a.decimals(), 14);
    assert_eq!(a.source(), s.source);

    let t3 = T0 + 3 * RES;
    assert_eq!(
        a.price(&btc(), &t3),
        Some(PriceData {
            price: Setup::px(3),
            timestamp: t3
        })
    );
    // The source would answer an off-tick time with tick 3; the adapter does not.
    assert_eq!(a.price(&btc(), &(t3 + 1)), None);
    // No price published for tick 10.
    assert_eq!(a.price(&btc(), &(T0 + 10 * RES)), None);
    // An asset the source does not have.
    assert_eq!(a.price(&Asset::Other(symbol_short!("DOGE")), &t3), None);
}

#[test]
fn prices_range_stops_after_a_few_source_reads() {
    let s = Setup::new(40);
    let a = s.adapter();
    let v = a.prices_range(&btc(), &T0, &20);
    assert_eq!(v.len(), MAX_SOURCE_READS);
    for (k, p) in v.iter().enumerate() {
        let t = T0 + k as u64 * RES;
        assert_eq!(
            p,
            Some(PriceData {
                price: Setup::px(k as u64),
                timestamp: t
            })
        );
    }
    // Recorded ticks cost no source read: the whole range comes back, capped at MAX_RANGE.
    s.record_all(40);
    let v = a.prices_range(&btc(), &T0, &40);
    assert_eq!(v.len(), MAX_RANGE);
    assert_eq!(v.get(31).unwrap().unwrap().price, Setup::px(31));
    // Unaligned starts have no prices at all.
    let v = a.prices_range(&btc(), &(T0 + 1), &4);
    assert_eq!(v.len(), 4);
    assert!(v.iter().all(|p| p.is_none()));
}

#[test]
fn record_is_write_once_and_outlives_the_source_history() {
    let s = Setup::new(10);
    let a = s.adapter();
    let assets = vec![&s.env, btc(), Asset::Other(symbol_short!("DOGE"))];
    assert_eq!(a.record(&assets, &T0), 1, "DOGE has no price");
    assert_eq!(a.record(&assets, &T0), 0, "already recorded");
    assert_eq!(a.try_record(&assets, &(T0 + 1)), Err(Ok(Error::Unaligned)));
    let many = vec![
        &s.env,
        btc(),
        btc(),
        btc(),
        btc(),
        btc(),
        btc(),
        btc(),
        btc(),
        btc(),
    ];
    assert_eq!(a.try_record(&many, &T0), Err(Ok(Error::TooManyAssets)));
    // A later change at the source does not change a recorded price.
    s.src().set(&btc(), &T0, &1);
    assert_eq!(a.price(&btc(), &T0).unwrap().price, Setup::px(0));

    s.record_all(10);
    s.src().forget_before(&(T0 + 1_000 * RES));
    assert_eq!(s.src().price(&btc(), &(T0 + 5 * RES)), None);
    assert_eq!(
        a.price(&btc(), &(T0 + 5 * RES)).unwrap().price,
        Setup::px(5)
    );
    let v = a.prices_range(&btc(), &T0, &10);
    assert_eq!(v.len(), 10);
    assert!(v.iter().all(|p| p.is_some()));
    // Nothing left to copy for a forgotten tick that was never recorded.
    assert_eq!(a.record(&vec![&s.env, btc()], &(T0 + 20 * RES)), 0);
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

/// Open an account, buy at tick 1 with a take profit that tick 20 reaches;
/// return the account after the scenario's own `settle` step.
fn scenario(settle: impl Fn(&Setup, &VenueClient, u64)) -> (Setup, venue::AccountState) {
    let s = Setup::new(40);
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
        take_profit: Some(Setup::px(20)),
    });
    v.place(&owner, &id, &tp);
    settle(&s, &v, id);
    (s, v.state(&id))
}

#[test]
fn venue_outcome_does_not_depend_on_recording_or_history_loss() {
    let end = T0 + 30 * RES + 120;
    // While the source still holds every tick, nobody recorded anything.
    let (_, fresh) = scenario(|s, v, id| {
        s.env.ledger().set_timestamp(end);
        let r = v.advance(&id, &u64::MAX);
        assert!(
            !r.more,
            "30 ticks fit one call even with the source-read cap"
        );
    });
    // The keeper recorded every tick; the source then forgot them all.
    let (_, archived) = scenario(|s, v, id| {
        s.env.ledger().set_timestamp(end);
        s.record_all(40);
        s.src().forget_before(&(T0 + 10_000 * RES));
        v.advance(&id, &u64::MAX);
    });
    assert_eq!(fresh, archived);
    assert_eq!(fresh.cursor, T0 + 30 * RES);
    // Bought at tick 1, sold at exactly the take profit at tick 20: no gap
    // from the source-read cap may skip a tick.
    assert!(
        fresh.positions.is_empty(),
        "the take profit closed the position"
    );
    let gross = 400 * TOKEN * (Setup::px(20) - Setup::px(1)) / Setup::px(1);
    assert!(fresh.balance > 1_000 * TOKEN && fresh.balance < 1_000 * TOKEN + gross);
}
