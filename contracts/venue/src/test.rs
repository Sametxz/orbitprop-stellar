extern crate std;

use super::*;
use demo_oracle::{Asset as OracleAsset, DemoOracle, DemoOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Event as _,
};

const RES: u64 = 10;
const START_TIME: u64 = 1_765_000_000; // aligned to RES
/// 1.0 at the oracle's 14 decimals.
const P: i128 = 100_000_000_000_000;
/// 1 token at 7 decimals.
const TOKEN: i128 = 10_000_000;

struct Setup {
    env: Env,
    venue: Address,
    oracle: Address,
    manager: Address,
    owner: Address,
    t0: u64,
}

impl Setup {
    /// Oracle with BTC and ETH series (index k = tick t0 + k * RES), sealed at START_TIME.
    fn new(btc: &[i128], eth: &[i128]) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(START_TIME);

        let admin = Address::generate(&env);
        let oracle = env.register(
            DemoOracle,
            (
                admin,
                OracleAsset::Other(symbol_short!("USD")),
                14u32,
                RES as u32,
            ),
        );
        let oc = DemoOracleClient::new(&env, &oracle);
        for (sym, series) in [(symbol_short!("BTC"), btc), (symbol_short!("ETH"), eth)] {
            for (i, chunk) in series.chunks(demo_oracle::CHUNK as usize).enumerate() {
                let mut v = Vec::new(&env);
                for p in chunk {
                    v.push_back(*p);
                }
                oc.load(&OracleAsset::Other(sym.clone()), &(i as u32), &v);
            }
        }
        oc.seal();
        let t0 = oc.t0().unwrap();

        let venue = env.register(Venue, ());
        Setup {
            manager: Address::generate(&env),
            owner: Address::generate(&env),
            env,
            venue,
            oracle,
            t0,
        }
    }

    fn client(&self) -> VenueClient<'_> {
        VenueClient::new(&self.env, &self.venue)
    }

    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }

    fn limits() -> Limits {
        Limits {
            start: 1_000 * TOKEN,
            daily_bps: 300,
            trail_bps: 200,
            fee_ppm: 450,
            max_positions: 5,
            max_fill_delay_ticks: 3,
        }
    }

    fn open(&self) -> u64 {
        self.open_with(0, 2)
    }

    /// Open with a finality lag and the first `n` of BTC, ETH and SOL
    /// (SOL has no series in the oracle).
    fn open_with(&self, finality_lag: u64, n: u32) -> u64 {
        let mut markets = vec![
            &self.env,
            MarketSpec {
                asset: Asset::Other(symbol_short!("BTC")),
                leverage: 5,
            },
            MarketSpec {
                asset: Asset::Other(symbol_short!("ETH")),
                leverage: 5,
            },
            MarketSpec {
                asset: Asset::Other(symbol_short!("SOL")),
                leverage: 5,
            },
        ];
        while markets.len() > n {
            markets.pop_back();
        }
        self.client().open_account(
            &self.manager,
            &self.owner,
            &self.oracle,
            &markets,
            &Self::limits(),
            &finality_lag,
        )
    }
}

/// `n` prices starting at `start` (whole units), changing by `step_bps` per tick.
fn path(start: i128, step_bps: i128, n: usize) -> std::vec::Vec<i128> {
    let mut px = start * P;
    (0..n)
        .map(|_| {
            let out = px;
            px = px + px * step_bps / 10_000;
            out
        })
        .collect()
}

fn flat(n: usize) -> std::vec::Vec<i128> {
    path(100, 0, n)
}

fn long_btc(tokens: i128) -> OrderReq {
    OrderReq::Open(OpenReq {
        market: 0,
        side: Side::Long,
        notional: tokens * TOKEN,
    })
}

#[test]
fn open_account_stores_info_and_needs_manager_auth() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    assert_eq!(id, 1);
    let auths = s.env.auths();
    assert_eq!(auths[0].0, s.manager);

    let c = s.client();
    let info = c.info(&id);
    assert_eq!(info.owner, s.owner);
    assert_eq!(info.resolution, RES);
    let st = c.state(&id);
    assert_eq!(st.status, Status::Active);
    assert_eq!(st.balance, 1_000 * TOKEN);
    assert_eq!(st.cursor, START_TIME);
    assert_eq!(st.floor, 980 * TOKEN);

    // A second account gets the next id.
    assert_eq!(s.open(), 2);
    assert_eq!(c.try_info(&3), Err(Ok(Error::AccountNotFound)));
}

#[test]
fn open_account_rejects_bad_config() {
    let s = Setup::new(&flat(300), &flat(300));
    let c = s.client();
    let none = Vec::new(&s.env);
    assert_eq!(
        c.try_open_account(&s.manager, &s.owner, &s.oracle, &none, &Setup::limits(), &0),
        Err(Ok(Error::InvalidConfig))
    );
    let markets = vec![
        &s.env,
        MarketSpec {
            asset: Asset::Other(symbol_short!("BTC")),
            leverage: 0,
        },
    ];
    assert_eq!(
        c.try_open_account(
            &s.manager,
            &s.owner,
            &s.oracle,
            &markets,
            &Setup::limits(),
            &0
        ),
        Err(Ok(Error::InvalidConfig))
    );
}

#[test]
fn market_order_fills_at_the_next_tick_price() {
    // BTC rises 1 % per tick.
    let s = Setup::new(&path(100, 100, 300), &flat(300));
    let id = s.open();
    let c = s.client();
    let k0 = (START_TIME - s.t0) / RES; // series index at the opening tick

    s.at(START_TIME + 3);
    let p = c.place(&s.owner, &id, &long_btc(2_000));
    assert_eq!(
        p,
        Placement {
            order: 1,
            active_from: START_TIME + RES,
            queued: false
        }
    );
    assert_eq!(c.state(&id).orders.len(), 1);

    s.at(START_TIME + RES);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!(
        (r.ticks, r.fills, r.more, r.cursor),
        (1, 1, false, START_TIME + RES)
    );
    let st = c.state(&id);
    assert_eq!(st.orders.len(), 0);
    let pos = st.positions.get(0).unwrap();
    let expected_entry = path(100, 100, 300)[(k0 + 1) as usize];
    assert_eq!((pos.id, pos.entry), (1, expected_entry));
    // Fee: ceil(2000 tokens * 0.045 %) = 0.9 token.
    assert_eq!(st.balance, 1_000 * TOKEN - 9_000_000);

    // One tick later the view marks the position at +1 %.
    s.at(START_TIME + 2 * RES);
    let v = c.view(&id);
    assert!(v.settled);
    assert_eq!(v.state.cursor, START_TIME + 2 * RES);
    assert_eq!(v.equity, Some(1_000 * TOKEN - 9_000_000 + 20 * TOKEN));
    assert_eq!(v.used_margin, 400 * TOKEN);
    // summary is the same view in a few numbers.
    let sm = c.summary(&id);
    assert_eq!(
        sm,
        AccountSummary {
            status: Status::Active,
            balance: v.state.balance,
            equity: v.equity,
            hwm: v.state.hwm,
            floor: v.state.floor,
            sod: v.state.sod,
            positions: 1,
            orders: 0,
            intents: 0,
            cursor: START_TIME + 2 * RES,
            settled: true,
        }
    );
    // view and summary wrote nothing.
    assert_eq!(c.state(&id).cursor, START_TIME + RES);
}

#[test]
fn close_realizes_pnl() {
    let s = Setup::new(&path(100, 100, 300), &flat(300));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(1_000));
    s.at(START_TIME + RES + 5);
    // Settle-on-touch fills the open before the close is placed.
    assert_eq!(c.place(&s.owner, &id, &OrderReq::Close(1)).order, 2);
    s.at(START_TIME + 2 * RES);
    c.advance(&id, &u64::MAX);
    let st = c.state(&id);
    assert_eq!(st.positions.len(), 0);
    // +1 % on 1000 tokens = +10, minus two fees of 0.45.
    assert_eq!(st.balance, 1_000 * TOKEN + 10 * TOKEN - 2 * 4_500_000);
    assert_eq!(st.hwm, st.balance);
}

#[test]
fn breach_halts_the_account() {
    // BTC falls 1 % per tick; 3000 tokens long loses 30 per tick: the 2 %
    // trailing floor (980) breaks on the first marked tick.
    let s = Setup::new(&path(100, -100, 300), &flat(300));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(3_000));
    s.at(START_TIME + 5 * RES);
    let r = c.advance(&id, &u64::MAX);
    assert!(r.halted);
    let st = c.state(&id);
    assert_eq!(st.status, Status::Halted);
    assert_eq!(st.positions.len(), 0);
    assert!(st.balance < 980 * TOKEN);
    assert_eq!(
        c.try_place(&s.owner, &id, &long_btc(1)),
        Err(Ok(Error::NotActive))
    );
}

#[test]
fn cancel_before_active_never_fills() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    let c = s.client();
    s.at(START_TIME + 1);
    c.place(&s.owner, &id, &long_btc(100));
    s.at(START_TIME + 2);
    c.cancel(&s.owner, &id, &1);
    s.at(START_TIME + 10 * RES);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!(r.fills, 0);
    assert_eq!(c.state(&id).positions.len(), 0);
    assert_eq!(
        c.try_cancel(&s.owner, &id, &1),
        Err(Ok(Error::OrderNotFound))
    );
}

#[test]
fn only_the_owner_trades() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    let c = s.client();
    let stranger = Address::generate(&s.env);
    assert_eq!(
        c.try_place(&stranger, &id, &long_btc(1)),
        Err(Ok(Error::NotOwner))
    );
    assert_eq!(c.try_cancel(&stranger, &id, &1), Err(Ok(Error::NotOwner)));

    c.place(&s.owner, &id, &long_btc(1));
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.owner);
}

#[test]
fn advance_is_permissionless_and_idempotent() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(100));
    s.at(START_TIME + 5 * RES);
    let r1 = c.advance(&id, &u64::MAX);
    assert!(s.env.auths().is_empty());
    assert_eq!(r1.ticks, 5);
    let st = c.state(&id);
    let r2 = c.advance(&id, &u64::MAX);
    assert_eq!((r2.ticks, r2.fills), (0, 0));
    assert_eq!(c.state(&id), st);
    // `until` never goes past now.
    s.at(START_TIME + 6 * RES - 1);
    assert_eq!(c.advance(&id, &u64::MAX).cursor, START_TIME + 5 * RES);
}

#[test]
fn bounded_work_and_settle_on_touch() {
    let s = Setup::new(&flat(400), &flat(400));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(100));
    let now = START_TIME + 200 * RES + 4;
    s.at(now);
    // Too many ticks for one call: the call advances 64 and queues the intent.
    let p = c.place(&s.owner, &id, &long_btc(1));
    assert_eq!(
        p,
        Placement {
            order: 0,
            active_from: START_TIME + 201 * RES,
            queued: true
        }
    );
    let st = c.state(&id);
    assert_eq!(st.cursor, START_TIME + 64 * RES);
    assert_eq!(st.intents.len(), 1);
    let v = c.view(&id);
    assert!(!v.settled);
    let mut calls = 0;
    loop {
        calls += 1;
        let r = c.advance(&id, &u64::MAX);
        assert!(r.ticks <= MAX_TICKS);
        if !r.more {
            break;
        }
    }
    assert_eq!(calls, 3); // the remaining 136 ticks at 64 per call
                          // The last advance reached the intent and placed the order.
    let placed = OrderPlaced {
        account: id,
        order: 2,
        req: long_btc(1),
        active_from: START_TIME + 201 * RES,
    };
    assert!(s
        .env
        .events()
        .all()
        .events()
        .contains(&placed.to_xdr(&s.env, &s.venue)));
    let st = c.state(&id);
    assert_eq!(st.intents.len(), 0);
    assert_eq!(st.orders.len(), 1);
    assert_eq!(
        st.orders.get(0).unwrap().active_from,
        START_TIME + 201 * RES
    );
}

/// An exit made while the account is far behind takes effect at the same
/// tick as if a keeper had kept it current: the trader decides the timing of
/// their intents, callers only when the work happens.
#[test]
fn exit_timing_does_not_depend_on_keepers() {
    fn scenario(keeper: bool) -> AccountState {
        let s = Setup::new(&path(100, 37, 400), &flat(400));
        let id = s.open();
        let c = s.client();
        c.place(&s.owner, &id, &long_btc(1_000));
        let exit = START_TIME + 150 * RES + 7;
        if keeper {
            let mut t = START_TIME;
            while t + RES <= exit {
                t += RES;
                s.at(t);
                c.advance(&id, &u64::MAX);
            }
        }
        s.at(exit);
        let p = c.place(&s.owner, &id, &OrderReq::Close(1));
        assert_eq!(p.queued, !keeper);
        assert_eq!(p.active_from, START_TIME + 151 * RES);
        s.at(START_TIME + 160 * RES);
        while c.advance(&id, &u64::MAX).more {}
        c.state(&id)
    }
    let with_keeper = scenario(true);
    let without = scenario(false);
    assert_eq!(with_keeper.positions.len(), 0);
    assert_eq!(with_keeper, without);
}

#[test]
fn queued_intents_are_bounded_and_rejections_are_reported() {
    let s = Setup::new(&flat(1_000), &flat(1_000));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(100));
    // 500 ticks behind: each call advances 64 and queues its intent.
    let t = START_TIME + 500 * RES;
    s.at(t);
    for _ in 0..MAX_INTENTS {
        assert!(c.cancel(&s.owner, &id, &9));
    }
    assert_eq!(c.try_cancel(&s.owner, &id, &9), Err(Ok(Error::QueueFull)));
    // The last advance reaches the intents and rejects them: order 9 never existed.
    while c.advance(&id, &u64::MAX).more {}
    let rejected = IntentRejected {
        account: id,
        at: t,
        error: Error::OrderNotFound as u32,
    };
    assert!(s
        .env
        .events()
        .all()
        .events()
        .contains(&rejected.to_xdr(&s.env, &s.venue)));
    assert_eq!(c.state(&id).intents.len(), 0);
}

#[test]
fn idle_accounts_fast_forward() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    let c = s.client();
    s.at(START_TIME + 10_000 * RES);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!(
        (r.ticks, r.more, r.cursor),
        (0, false, START_TIME + 10_000 * RES)
    );
}

/// The same intents give the same state whether a keeper advances every
/// tick or nobody advances until the owner acts.
#[test]
fn keepers_change_timing_not_outcomes() {
    fn scenario(keeper: bool) -> AccountState {
        let s = Setup::new(&path(100, 37, 300), &path(50, -23, 300));
        let id = s.open();
        let c = s.client();
        let eth_short = OrderReq::Open(OpenReq {
            market: 1,
            side: Side::Short,
            notional: 700 * TOKEN,
        });
        let intents: [(u64, OrderReq); 4] = [
            (3, long_btc(1_500)),
            (27, eth_short),
            (95, OrderReq::Close(1)),
            (140, OrderReq::Close(2)),
        ];
        let mut t = START_TIME;
        for (offset, req) in intents {
            let at = START_TIME + offset;
            while keeper && t + RES <= at {
                t += RES;
                s.at(t);
                c.advance(&id, &u64::MAX);
            }
            s.at(at);
            c.place(&s.owner, &id, &req);
        }
        s.at(START_TIME + 30 * RES);
        c.advance(&id, &u64::MAX);
        c.state(&id)
    }
    let with_keeper = scenario(true);
    let without = scenario(false);
    assert_eq!(with_keeper.positions.len(), 0);
    assert_eq!(with_keeper, without);
}

#[test]
fn finality_lag_holds_back_unpublished_ticks() {
    const LAG: u64 = 25;
    let s = Setup::new(&path(100, 100, 300), &flat(300));
    let id = s.open_with(LAG, 2);
    let c = s.client();
    assert_eq!(c.info(&id).finality_lag, LAG);
    let active_from = c.place(&s.owner, &id, &long_btc(1_000)).active_from;
    assert_eq!(active_from, START_TIME + RES);

    // One second before the tick is final: nothing is processed for it.
    s.at(active_from + LAG - 1);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!((r.ticks, r.fills, r.cursor), (0, 0, START_TIME));
    assert!(s.env.events().all().events().is_empty());
    let v = c.view(&id);
    assert_eq!(v.state.positions.len(), 0);
    assert_eq!(v.final_until, active_from - 1);
    // Settle-on-touch respects the same bound: the order is still waiting.
    assert_eq!(c.state(&id).orders.len(), 1);

    // Once final, the tick is processed at its own price.
    s.at(active_from + LAG);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!((r.fills, r.cursor), (1, active_from));
    let k = ((active_from - s.t0) / RES) as usize;
    assert_eq!(
        c.state(&id).positions.get(0).unwrap().entry,
        path(100, 100, 300)[k]
    );
}

#[test]
fn missing_price_at_a_final_tick_is_a_gap() {
    const LAG: u64 = 25;
    let s = Setup::new(&flat(300), &flat(300));
    // Market 2 (SOL) has no series: its price is missing at every final tick.
    let id = s.open_with(LAG, 3);
    let c = s.client();
    let sol = OrderReq::Open(OpenReq {
        market: 2,
        side: Side::Long,
        notional: 100 * TOKEN,
    });
    let Placement {
        order, active_from, ..
    } = c.place(&s.owner, &id, &sol);
    s.at(active_from + LAG);
    c.advance(&id, &u64::MAX);
    let gap = TickGap {
        account: id,
        market: 2,
        tick: active_from,
    };
    assert_eq!(
        s.env.events().all().events(),
        std::vec![gap.to_xdr(&s.env, &s.venue)].as_slice()
    );
    // After max_fill_delay_ticks more final ticks it is cancelled.
    s.at(active_from + 3 * RES + LAG);
    c.advance(&id, &u64::MAX);
    let cancelled = OrderCancelled {
        account: id,
        order,
        reason: CancelReason::NoPrice,
        tick: active_from + 3 * RES,
    };
    assert!(s
        .env
        .events()
        .all()
        .events()
        .contains(&cancelled.to_xdr(&s.env, &s.venue)));
}

#[test]
fn finality_lag_is_bounded() {
    let s = Setup::new(&flat(300), &flat(300));
    let markets = vec![
        &s.env,
        MarketSpec {
            asset: Asset::Other(symbol_short!("BTC")),
            leverage: 5,
        },
    ];
    assert_eq!(
        s.client().try_open_account(
            &s.manager,
            &s.owner,
            &s.oracle,
            &markets,
            &Setup::limits(),
            &(MAX_FINALITY_LAG + 1)
        ),
        Err(Ok(Error::InvalidConfig))
    );
}
