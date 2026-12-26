extern crate std;

use super::*;
use demo_oracle::{Asset as OracleAsset, DemoOracle, DemoOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{
        cost_estimate::{InvocationResourceLimits, NetworkInvocationResourceLimits},
        Address as _, Events as _, Ledger as _,
    },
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
        Self::with(&[(symbol_short!("BTC"), btc), (symbol_short!("ETH"), eth)])
    }

    /// Like `new`, with any set of series.
    fn with(series: &[(Symbol, &[i128])]) -> Self {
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
        for (sym, series) in series {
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
            idle_secs: 0,
        }
    }

    fn open(&self) -> u64 {
        self.open_with(0, 2)
    }

    /// Open one that expires after `idle_secs`, as `manager`.
    fn open_as(&self, manager: &Address, idle_secs: u64) -> u64 {
        let btc = MarketSpec {
            asset: Asset::Other(symbol_short!("BTC")),
            leverage: 5,
        };
        let limits = Limits {
            idle_secs,
            ..Self::limits()
        };
        self.client().open_account(
            manager,
            &self.owner,
            &self.oracle,
            &vec![&self.env, btc],
            &limits,
            &0,
        )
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
    assert_eq!(v.equity, 1_000 * TOKEN - 9_000_000 + 20 * TOKEN);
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
            expires_at: u64::MAX,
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
    assert_eq!(r.status, Status::Halted);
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

/// What a trader has the venue accept can be read from its events, also a
/// cancel that came too late to stop a fill.
#[test]
fn an_accepted_cancel_leaves_an_event() {
    const LAG: u64 = RES / 2;
    let s = Setup::new(&flat(2_000), &flat(2_000));
    let id = s.open_with(LAG, 2);
    let c = s.client();
    let accepted = |order, cancel_from| {
        CancelAccepted {
            account: id,
            order,
            cancel_from,
        }
        .to_xdr(&s.env, &s.venue)
    };
    let cancelled = |order, tick| {
        OrderCancelled {
            account: id,
            order,
            reason: CancelReason::User,
            tick,
        }
        .to_xdr(&s.env, &s.venue)
    };
    let events = || s.env.events().all().events().to_vec();
    let tick = |k: u64| START_TIME + k * RES;
    let far = OrderReq::Limit(priced(0, Side::Long, 1, 50 * P));

    // An order that does not act yet is gone at once.
    c.place(&s.owner, &id, &far);
    c.cancel(&s.owner, &id, &1);
    assert_eq!(events(), [accepted(1, tick(1)), cancelled(1, tick(1))]);

    // One that does is gone when the next tick is processed.
    c.place(&s.owner, &id, &far);
    s.at(tick(1));
    c.cancel(&s.owner, &id, &2);
    assert_eq!(events(), [accepted(2, tick(2))]);
    s.at(tick(2) + LAG);
    c.advance(&id, &u64::MAX);
    assert_eq!(events(), [cancelled(2, tick(2))]);

    // At a tick that has begun it still fills.
    c.place(&s.owner, &id, &long_btc(10));
    s.at(tick(3) + 1);
    c.cancel(&s.owner, &id, &3);
    assert_eq!(events(), [accepted(3, tick(4))]);
    s.at(tick(4) + LAG);
    c.advance(&id, &u64::MAX);
    assert_eq!(c.state(&id).positions.len(), 1);

    // An account that is behind takes it when it gets there.
    c.place(&s.owner, &id, &far);
    s.at(tick(1_000));
    assert!(c.cancel(&s.owner, &id, &4));
    assert!(!events().contains(&accepted(4, tick(1_001))));
    while c.advance(&id, &u64::MAX).more {}
    assert_eq!(events().last(), Some(&accepted(4, tick(1_001))));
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
    let now = START_TIME + 300 * RES + 4;
    s.at(now);
    // Too many ticks for one call: the call advances MAX_TICKS and queues the intent.
    let p = c.place(&s.owner, &id, &long_btc(1));
    assert_eq!(
        p,
        Placement {
            order: 0,
            active_from: START_TIME + 301 * RES,
            queued: true
        }
    );
    let st = c.state(&id);
    assert_eq!(st.cursor, START_TIME + u64::from(MAX_TICKS) * RES);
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
    assert_eq!(calls, (300 - MAX_TICKS).div_ceil(MAX_TICKS)); // the remaining ticks
                                                              // The last advance reached the intent and placed the order.
    let placed = OrderPlaced {
        account: id,
        order: 2,
        req: long_btc(1),
        active_from: START_TIME + 301 * RES,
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
        START_TIME + 301 * RES
    );
}

#[test]
fn advance_many_shares_one_budget_and_changes_no_outcome() {
    let s = Setup::new(&path(100, 1, 1_000), &flat(1_000));
    let c = s.client();
    let (a, b, single) = (s.open(), s.open(), s.open());
    for id in [a, b, single] {
        c.place(&s.owner, &id, &long_btc(100));
    }
    s.at(START_TIME + 300 * RES);
    // Batched: never more ticks per call than one advance may process.
    let mut calls = 0;
    loop {
        calls += 1;
        let reports = c.advance_many(&vec![&s.env, a, b], &u64::MAX);
        assert!(!reports.is_empty());
        assert!(reports.iter().map(|r| r.ticks).sum::<u32>() <= MAX_TICKS);
        if c.state(&a).cursor == START_TIME + 300 * RES
            && c.state(&b).cursor == START_TIME + 300 * RES
        {
            break;
        }
    }
    assert_eq!(calls, (2 * 300u32).div_ceil(MAX_TICKS));
    while c.advance(&single, &u64::MAX).more {}
    assert_eq!(c.state(&a), c.state(&single));
    assert_eq!(c.state(&b), c.state(&single));
    // Nothing left to do: every account reports no ticks.
    let idle = c.advance_many(&vec![&s.env, a, b], &u64::MAX);
    assert_eq!(idle.len(), 2);
    assert!(idle.iter().all(|r| r.ticks == 0 && !r.more));
    assert!(s.env.auths().is_empty(), "permissionless");

    let nine = vec![&s.env, a, a, a, a, a, a, a, a, a];
    assert_eq!(
        c.try_advance_many(&nine, &u64::MAX),
        Err(Ok(Error::BatchTooLarge))
    );
    assert_eq!(
        c.try_advance_many(&vec![&s.env, a, 99], &u64::MAX),
        Err(Ok(Error::AccountNotFound))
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
    let s = Setup::new(&flat(2_000), &flat(2_000));
    let id = s.open();
    let c = s.client();
    c.place(&s.owner, &id, &long_btc(100));
    // 1,000 ticks behind: each call advances MAX_TICKS and queues its intent.
    let t = START_TIME + 1_000 * RES;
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

/// A stranger who opens accounts must not change the number of our next one:
/// a purchase signed for that number would fail.
#[test]
fn each_manager_numbers_its_own_accounts() {
    let s = Setup::new(&flat(300), &flat(300));
    let c = s.client();
    assert_eq!(c.opened(&s.manager), None);
    assert_eq!((s.open(), s.open()), (1, 2));
    let strangers = [Address::generate(&s.env), Address::generate(&s.env)];
    for (k, stranger) in (1..).zip(&strangers) {
        for n in 1..=3 {
            assert_eq!(s.open_as(stranger, 0), k * IDS_PER_MANAGER + n);
        }
        let first = k * IDS_PER_MANAGER + 1;
        assert_eq!(c.opened(stranger), Some(Opened { first, count: 3 }));
    }
    assert_eq!(s.open(), 3);
    let ours = Opened { first: 1, count: 3 };
    assert_eq!(c.opened(&s.manager), Some(ours));
    assert_eq!(c.info(&3).manager, s.manager);
    assert_eq!(c.info(&(IDS_PER_MANAGER + 1)).manager, strangers[0]);
    assert_eq!(c.try_info(&4), Err(Ok(Error::AccountNotFound)));
}

/// A manager that has used up its numbers gets no more of them, rather than
/// one of the next manager's.
#[test]
fn a_full_row_of_numbers_does_not_run_into_the_next() {
    let s = Setup::new(&flat(300), &flat(300));
    let nearly = Opened {
        first: s.open(),
        count: IDS_PER_MANAGER - 2,
    };
    s.env.as_contract(&s.venue, || {
        let key = DataKey::Manager(s.manager.clone());
        s.env.storage().persistent().set(&key, &nearly);
    });
    assert_eq!(s.open(), IDS_PER_MANAGER - 1);
    let i = s.client().info(&1);
    assert_eq!(
        s.client()
            .try_open_account(&s.manager, &s.owner, &i.oracle, &i.markets, &i.limits, &0),
        Err(Ok(Error::Math))
    );
    let next = Address::generate(&s.env);
    assert_eq!(s.open_as(&next, 0), IDS_PER_MANAGER + 1);
}

/// The stored state is the same whoever advanced the account and when, down
/// to the order of its entries.
#[test]
fn the_stored_state_does_not_show_who_advanced() {
    let run = |keeper: bool| {
        let s = Setup::new(&flat(300), &flat(300));
        let id = s.open();
        let c = s.client();
        let far = OrderReq::Limit(priced(0, Side::Long, 1, 50 * P));
        for _ in 0..3 {
            c.place(&s.owner, &id, &far);
        }
        // The first has been active for a tick, so it goes at the next one.
        s.at(START_TIME + RES);
        c.cancel(&s.owner, &id, &1);
        s.at(START_TIME + 3 * RES);
        if keeper {
            c.advance(&id, &u64::MAX);
        }
        c.place(&s.owner, &id, &far);
        c.state(&id)
    };
    let st = run(true);
    let ids: std::vec::Vec<u32> = st.orders.iter().map(|o| o.id).collect();
    assert_eq!(ids, [2, 3, 4]);
    assert_eq!(run(false), st);

    // Positions too: the first one's place is free when a third opens, all by
    // orders that were there from the start.
    let run = |keeper: bool| {
        let px = path(100, 100, 300);
        let s = Setup::new(&px, &flat(300));
        let id = s.open();
        let c = s.client();
        let at = |ticks: u64| px[((START_TIME - s.t0) / RES + ticks) as usize];
        c.place(&s.owner, &id, &long_btc(10));
        c.place(&s.owner, &id, &long_btc(10));
        let first = BracketsReq {
            position: 1,
            stop_loss: None,
            take_profit: Some(at(3)),
        };
        c.place(&s.owner, &id, &OrderReq::Brackets(first));
        let third = priced(0, Side::Long, 10, at(6));
        c.place(&s.owner, &id, &OrderReq::Stop(third));
        if keeper {
            s.at(START_TIME + 5 * RES);
            c.advance(&id, &u64::MAX);
        }
        s.at(START_TIME + 8 * RES);
        c.advance(&id, &u64::MAX);
        c.state(&id)
    };
    let st = run(true);
    let ids: std::vec::Vec<u32> = st.positions.iter().map(|p| p.id).collect();
    assert_eq!(ids, [2, 4]);
    assert_eq!(run(false), st);
}

/// An account nobody uses ends, whoever notices, and takes no order from the
/// second its time is up.
#[test]
fn an_idle_account_expires_for_good() {
    let idle = 50 * RES + 5;
    let s = Setup::new(&path(100, 10, 300), &flat(300));
    let c = s.client();
    let id = s.open_as(&s.manager, idle);
    assert_eq!(c.summary(&id).expires_at, START_TIME + idle);
    // An order keeps it alive.
    let placed = START_TIME + 30 * RES + 2;
    s.at(placed);
    c.place(&s.owner, &id, &long_btc(100));
    let due = placed + idle;
    let sm = c.summary(&id);
    assert_eq!((sm.status, sm.expires_at), (Status::Active, due));
    assert_eq!(c.state(&id).touched_at, placed);
    s.at(due - 1);
    assert_eq!(c.summary(&id).positions, 1);
    // Its time is up, but the next tick has not come yet.
    s.at(due);
    assert_eq!(
        c.try_place(&s.owner, &id, &OrderReq::Close(1)),
        Err(Ok(Error::Expired))
    );
    assert_eq!(c.try_cancel(&s.owner, &id, &1), Err(Ok(Error::Expired)));

    let last = due / RES * RES + RES;
    s.at(last + 20 * RES);
    let before = c.view(&id);
    let r = c.advance(&id, &u64::MAX);
    assert_eq!((r.status, r.more), (Status::Expired, false));
    let ended = AccountExpired {
        account: id,
        tick: last,
        equity: before.equity + 450_000, // before the fee of the last fill
    };
    let events = s.env.events().all();
    assert!(events.events().contains(&ended.to_xdr(&s.env, &s.venue)));
    let st = c.state(&id);
    assert_eq!(st, before.state);
    assert_eq!((st.status, st.positions.len()), (Status::Expired, 0));
    assert!(st.balance > 1_000 * TOKEN, "closed at the last price");
    for t in [last + 20 * RES, last + 10_000 * RES] {
        s.at(t);
        assert_eq!(
            c.try_place(&s.owner, &id, &long_btc(1)),
            Err(Ok(Error::NotActive))
        );
        assert_eq!(c.advance(&id, &u64::MAX).status, Status::Expired);
    }
}

/// A price source that stops: the price of the k-th tick since
/// `START_TIME` is 100 + k, up to the tick it is told to stop after. It can
/// also stop saying how far it has published.
mod stopping_oracle {
    use super::{P, RES, START_TIME};
    use crate::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, symbol_short, Env, Vec};

    #[contract]
    pub struct StoppingOracle;

    #[contractimpl]
    impl StoppingOracle {
        pub fn stop_after(env: Env, tick: u64) {
            env.storage().instance().set(&symbol_short!("last"), &tick);
        }
        pub fn be_silent(env: Env, yes: bool) {
            let key = symbol_short!("silent");
            env.storage().instance().set(&key, &yes);
        }
        pub fn resolution(_env: Env) -> u32 {
            RES as u32
        }
        pub fn last_timestamp(env: Env) -> u64 {
            let key = symbol_short!("silent");
            assert!(!env.storage().instance().get(&key).unwrap_or(false));
            env.ledger().timestamp()
        }
        pub fn prices_range(env: Env, _asset: Asset, from: u64, n: u32) -> Vec<Option<PriceData>> {
            let last: u64 = env
                .storage()
                .instance()
                .get(&symbol_short!("last"))
                .unwrap_or(u64::MAX);
            let mut out = Vec::new(&env);
            for i in 0..n {
                let timestamp = from + u64::from(i) * RES;
                let price = P * i128::from(100 + (timestamp - START_TIME) / RES);
                out.push_back((timestamp <= last).then_some(PriceData { price, timestamp }));
            }
            out
        }
    }
}

/// When a market has no more prices, a position in it keeps the last one it
/// had, however often the account is written in between, and after a day its
/// trader can still get out at that price.
#[test]
fn a_position_whose_market_has_stopped_keeps_its_last_price() {
    use stopping_oracle::{StoppingOracle, StoppingOracleClient};
    const DAY: u64 = 86_400;
    let mut s = Setup::new(&flat(2), &flat(2));
    s.oracle = s.env.register(StoppingOracle, ());
    let c = s.client();
    let id = s.open_as(&s.manager, 0);
    c.place(&s.owner, &id, &long_btc(100));
    let last = START_TIME + 5 * RES;
    StoppingOracleClient::new(&s.env, &s.oracle).stop_after(&last);

    let fee = 450_000;
    let gain = 100 * TOKEN * 4 / 101; // from 101 to 105
    for ticks in [5, 6, 7, 40] {
        s.at(START_TIME + ticks * RES);
        c.advance(&id, &u64::MAX);
        let p = c.state(&id).positions.get(0).unwrap();
        assert_eq!((p.entry, p.mark, p.marked_at), (101 * P, 105 * P, last));
        assert_eq!(c.view(&id).equity, 1_000 * TOKEN - fee + gain);
        assert_eq!(c.summary(&id).equity, 1_000 * TOKEN - fee + gain);
    }
    let close = |at: u64| {
        s.at(at);
        while c.advance(&id, &u64::MAX).more {}
        c.place(&s.owner, &id, &OrderReq::Close(1));
        s.at(at + 5 * RES);
        c.advance(&id, &u64::MAX);
        c.state(&id)
    };
    // The price may come back: for a day a close waits for it, and gives up.
    let st = close(last + DAY - 5 * RES);
    assert_eq!((st.positions.len(), st.orders.len()), (1, 0));
    let st = close(last + DAY);
    assert_eq!((st.positions.len(), st.orders.len()), (0, 0));
    assert_eq!(st.balance, 1_000 * TOKEN - 2 * fee + gain);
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

fn priced(market: u32, side: Side, tokens: i128, price: i128) -> PricedReq {
    PricedReq {
        market,
        side,
        notional: tokens * TOKEN,
        price,
    }
}

#[test]
fn stop_entry_with_brackets_and_limit_entry() {
    // BTC rises 1 % per tick, ETH falls 1 % per tick.
    let btc = path(100, 100, 300);
    let eth = path(100, -100, 300);
    let s = Setup::new(&btc, &eth);
    let id = s.open();
    let c = s.client();
    let k0 = ((START_TIME - s.t0) / RES) as usize;
    let tick = |k: usize| START_TIME + k as u64 * RES;

    // A BTC stop entry two ticks up, with a take profit just above the
    // price three ticks after that, set while the entry is still pending.
    let p = c.place(
        &s.owner,
        &id,
        &OrderReq::Stop(priced(0, Side::Long, 100, btc[k0 + 2])),
    );
    let tp = btc[k0 + 5] + 1;
    c.place(
        &s.owner,
        &id,
        &OrderReq::Brackets(BracketsReq {
            position: p.order,
            stop_loss: Some(btc[k0] / 2),
            take_profit: Some(tp),
        }),
    );
    // An ETH limit entry just below the price two ticks down.
    let px = eth[k0 + 2] - 1;
    c.place(
        &s.owner,
        &id,
        &OrderReq::Limit(priced(1, Side::Long, 100, px)),
    );
    // Invalid requests fail at once.
    assert_eq!(
        c.try_place(
            &s.owner,
            &id,
            &OrderReq::Limit(priced(1, Side::Long, 100, 0))
        ),
        Err(Ok(Error::InvalidPrice))
    );
    assert_eq!(
        c.try_place(
            &s.owner,
            &id,
            &OrderReq::Brackets(BracketsReq {
                position: p.order,
                stop_loss: Some(btc[k0] * 2),
                take_profit: Some(btc[k0]),
            })
        ),
        Err(Ok(Error::BracketsCrossed))
    );

    s.at(tick(8));
    c.advance(&id, &u64::MAX);
    let fee = 450_000; // 0.045 % of 100 tokens
    let fill = |order, position, market, price, tick, realized| OrderFilled {
        account: id,
        order,
        position,
        market,
        side: Side::Long,
        notional: 100 * TOKEN,
        price,
        tick,
        fee,
        realized,
        closing: realized != 0,
    };
    let entry = btc[k0 + 3];
    let gain = ordeal_core::pnl::pnl(CoreSide::Long, 100 * TOKEN, entry, tp).unwrap();
    let expected = [
        // The stop fills at the price after the one that reached it.
        fill(1, 1, 0, entry, tick(3), 0),
        // The limit fills at its price at the first tick below it.
        fill(3, 3, 1, px, tick(3), 0),
        // The take profit fills at its price, below the tick price.
        fill(2, 1, 0, tp, tick(6), gain),
    ];
    let reached = OrderTriggered {
        account: id,
        order: 1,
        price: btc[k0 + 2],
        tick: tick(2),
    };
    let events = s.env.events().all();
    let reached = reached.to_xdr(&s.env, &s.venue);
    assert_eq!(events.events()[0], reached);
    let filled: std::vec::Vec<_> = events
        .events()
        .iter()
        .filter(|e| expected.iter().any(|f| f.to_xdr(&s.env, &s.venue) == **e))
        .collect();
    assert_eq!(filled.len(), 3);
    for (e, f) in filled.iter().zip(&expected) {
        assert_eq!(**e, f.to_xdr(&s.env, &s.venue));
    }
    assert!(tp < btc[k0 + 6]);
    let st = c.state(&id);
    assert_eq!(st.positions.len(), 1);
    assert_eq!(st.orders.len(), 0);
}

/// A stop loss that was reached is stored as that, whoever advances the account
/// in between, and closes the position at the next price even if that is above
/// the stop again.
#[test]
fn a_reached_stop_loss_is_stored_and_closes_at_the_next_price() {
    let t0 = Setup::new(&flat(60), &flat(60)).t0;
    let k = ((START_TIME - t0) / RES) as usize + 3;
    let mut btc = flat(60);
    (btc[k], btc[k + 1]) = (96 * P, 99 * P);
    let run = |stranger: bool| {
        let s = Setup::new(&btc, &flat(60));
        let c = s.client();
        let id = s.open();
        c.place(&s.owner, &id, &long_btc(100));
        let exits = BracketsReq {
            position: 1,
            stop_loss: Some(97 * P),
            take_profit: Some(98 * P),
        };
        // The price has been above the take profit, and will be again.
        s.at(START_TIME + 2 * RES);
        c.place(&s.owner, &id, &OrderReq::Brackets(exits));
        let reached = START_TIME + 3 * RES;
        s.at(reached);
        if stranger {
            c.advance(&id, &u64::MAX);
            let o = c.state(&id).orders.get(0).unwrap();
            assert_eq!((o.id, o.triggered), (2, true));
            assert_eq!(o.active_from, reached + RES);
            assert_eq!(c.state(&id).positions.len(), 1);
        }
        s.at(reached + 2 * RES);
        c.advance(&id, &u64::MAX);
        c.state(&id)
    };
    let st = run(true);
    assert_eq!(run(false), st);
    let fee = 450_000;
    assert_eq!((st.positions.len(), st.orders.len()), (0, 0));
    assert_eq!(st.balance, 1_000 * TOKEN - TOKEN - 2 * fee); // 100 to 99
}

/// A price source that does not say how far it has published, or a call so
/// deep that the question fails: nothing is processed, the account is not
/// called settled, and what its trader does waits.
#[test]
fn an_account_is_not_settled_if_its_price_source_is_silent() {
    use stopping_oracle::{StoppingOracle, StoppingOracleClient};
    let run = |silent: bool| {
        let mut s = Setup::new(&flat(2), &flat(2));
        s.oracle = s.env.register(StoppingOracle, ());
        let source = StoppingOracleClient::new(&s.env, &s.oracle);
        let c = s.client();
        let id = s.open_as(&s.manager, 0);
        c.place(&s.owner, &id, &long_btc(100));
        source.be_silent(&silent);
        s.at(START_TIME + 5 * RES);
        let (v, sm) = (c.view(&id), c.summary(&id));
        assert_eq!((v.settled, sm.settled), (!silent, !silent));
        assert_eq!(sm.positions, u32::from(!silent));
        let until = if silent { 0 } else { START_TIME + 5 * RES };
        assert_eq!(v.final_until, until);
        let r = c.advance(&id, &u64::MAX);
        assert_eq!((r.ticks, r.more), (if silent { 0 } else { 5 }, false));
        let p = c.place(&s.owner, &id, &OrderReq::Close(1));
        assert_eq!(p.queued, silent);
        source.be_silent(&false);
        s.at(START_TIME + 9 * RES);
        c.advance(&id, &u64::MAX);
        c.state(&id)
    };
    let st = run(false);
    assert_eq!((st.positions.len(), st.orders.len()), (0, 0));
    assert_eq!(run(true), st);
}

#[test]
fn delegates_trade_until_their_ledger() {
    let s = Setup::new(&flat(300), &flat(300));
    let id = s.open();
    let c = s.client();
    let key = Address::generate(&s.env);
    let stranger = Address::generate(&s.env);
    s.env.ledger().set_sequence_number(100);

    assert_eq!(
        c.try_place(&key, &id, &long_btc(1)),
        Err(Ok(Error::NotOwner))
    );
    // Only the owner delegates, to another key, for a bounded time.
    assert_eq!(
        c.try_set_delegate(&stranger, &id, &key, &200),
        Err(Ok(Error::NotOwner))
    );
    for bad in [100, 101 + MAX_DELEGATE_LEDGERS] {
        assert_eq!(
            c.try_set_delegate(&s.owner, &id, &key, &bad),
            Err(Ok(Error::BadDelegate))
        );
    }
    assert_eq!(
        c.try_set_delegate(&s.owner, &id, &s.owner, &200),
        Err(Ok(Error::BadDelegate))
    );
    c.set_delegate(&s.owner, &id, &key, &200);
    assert_eq!(s.env.auths()[0].0, s.owner);
    assert_eq!(
        c.delegate(&id),
        Some(Delegate {
            key: key.clone(),
            until_ledger: 200
        })
    );

    // The delegate signs its own orders and cancels.
    let p = c.place(&key, &id, &long_btc(1));
    assert_eq!(s.env.auths()[0].0, key);
    c.cancel(&key, &id, &p.order);
    // A delegate cannot delegate.
    assert_eq!(
        c.try_set_delegate(&key, &id, &stranger, &200),
        Err(Ok(Error::NotOwner))
    );

    // Past its ledger it is refused.
    s.env.ledger().set_sequence_number(201);
    assert_eq!(c.delegate(&id), None);
    assert_eq!(
        c.try_place(&key, &id, &long_btc(1)),
        Err(Ok(Error::NotOwner))
    );
    // Revoking ends it at once.
    c.set_delegate(&s.owner, &id, &key, &300);
    c.place(&key, &id, &long_btc(1));
    c.revoke_delegate(&s.owner, &id);
    assert_eq!(
        c.try_place(&key, &id, &long_btc(1)),
        Err(Ok(Error::NotOwner))
    );
    // The owner still trades.
    c.place(&s.owner, &id, &long_btc(1));
}

#[test]
fn a_venue_that_opens_nothing_new_stays_live_while_its_accounts_are_used() {
    let s = Setup::new(&path(100, 0, 8), &path(10, 0, 8));
    let c = s.client();
    // Entries live 60 days at most, so the instance of a venue that stops
    // opening accounts would be archived after that.
    const DAY: u32 = 17_280;
    s.env.ledger().set_max_entry_ttl(60 * DAY);
    s.env.ledger().set_sequence_number(1_000);
    let id = s.open();
    let oracle = DemoOracleClient::new(&s.env, &s.oracle);
    for step in 1..=9u32 {
        // Every 20 days the account is used, and its price source kept alive.
        s.env.ledger().set_sequence_number(1_000 + step * 20 * DAY);
        s.at(START_TIME + u64::from(step) * 20 * 86_400);
        oracle.extend_ttl();
        c.advance(&id, &u64::MAX);
    }
    use soroban_sdk::testutils::storage::Instance as _;
    let ttl = s
        .env
        .as_contract(&s.venue, || s.env.storage().instance().get_ttl());
    assert!(ttl >= 30 * DAY, "{ttl}");
}

// ---- What the heaviest calls use, with the release WASM and metered like the
// network. They need `stellar contract build` first, so they are ignored by
// default; CI runs them right after the build (`cargo test -p venue -- --ignored`). ----

fn release_wasm() -> std::vec::Vec<u8> {
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/wasm32v1-none/release/venue.wasm"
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

/// Worst realistic load for one account: every position slot open, each
/// with brackets that never trigger.
fn load_account(s: &Setup, id: u64) {
    load_markets(s, id, 2);
}

/// Five positions spread over the account's first `n` markets.
fn load_markets(s: &Setup, id: u64, n: u32) {
    let c = s.client();
    for i in 0..5u32 {
        c.place(
            &s.owner,
            &id,
            &OrderReq::Open(OpenReq {
                market: i % n,
                side: if i % 2 == 0 { Side::Long } else { Side::Short },
                notional: 100 * TOKEN,
            }),
        );
    }
}

fn bracket_account(s: &Setup, id: u64) {
    let c = s.client();
    for k in 0..5u32 {
        // Positions take the ids of the orders that opened them (1 to 5).
        let position = k + 1;
        let (sl, tp) = if k % 2 == 0 {
            (P, 1_000 * P)
        } else {
            (1_000 * P, P)
        };
        c.place(
            &s.owner,
            &id,
            &OrderReq::Brackets(BracketsReq {
                position,
                stop_loss: Some(sl),
                take_profit: Some(tp),
            }),
        );
    }
    let st = c.state(&id);
    assert_eq!((st.positions.len(), st.orders.len()), (5, 5));
}

#[test]
#[ignore]
fn wasm_advance_fits_the_networks_limits() {
    let mut s = Setup::new(&path(100, 1, 1_000), &path(100, -1, 1_000));
    s.venue = s.env.register(release_wasm().as_slice(), ());
    let id = s.open();
    let c = s.client();
    load_account(&s, id);
    s.at(START_TIME + RES);
    bracket_account(&s, id);
    s.at(START_TIME + 2 * RES + u64::from(MAX_TICKS) * RES);
    s.env.cost_estimate().budget().reset_unlimited();
    let r = c.advance(&id, &u64::MAX);
    half_is_free(&s.env, "advance of 128 ticks");
    assert_eq!((r.ticks, r.more), (MAX_TICKS, true));
}

/// The same full call with the most markets an account can have: the price
/// read per tick doubles, and it still fits.
#[test]
#[ignore]
fn wasm_advance_with_four_markets_fits_the_networks_limits() {
    let (up, down) = (path(100, 1, 1_000), path(100, -1, 1_000));
    let mut s = Setup::with(&[
        (symbol_short!("BTC"), &up),
        (symbol_short!("ETH"), &down),
        (symbol_short!("SOL"), &up),
        (symbol_short!("XLM"), &down),
    ]);
    s.venue = s.env.register(release_wasm().as_slice(), ());
    let c = s.client();
    let mut markets = Vec::new(&s.env);
    for sym in ["BTC", "ETH", "SOL", "XLM"] {
        markets.push_back(MarketSpec {
            asset: Asset::Other(Symbol::new(&s.env, sym)),
            leverage: 5,
        });
    }
    let id = c.open_account(
        &s.manager,
        &s.owner,
        &s.oracle,
        &markets,
        &Setup::limits(),
        &0,
    );
    load_markets(&s, id, 4);
    s.at(START_TIME + RES);
    bracket_account(&s, id);
    s.at(START_TIME + 2 * RES + u64::from(MAX_TICKS) * RES);
    s.env.cost_estimate().budget().reset_unlimited();
    let r = c.advance(&id, &u64::MAX);
    half_is_free(&s.env, "advance of 128 ticks, 4 markets");
    assert_eq!((r.ticks, r.more), (MAX_TICKS, true));
}

#[test]
#[ignore]
fn wasm_advance_many_fits_the_networks_limits() {
    let mut s = Setup::new(&path(100, 1, 1_000), &path(100, -1, 1_000));
    s.venue = s.env.register(release_wasm().as_slice(), ());
    let ids: std::vec::Vec<u64> = (0..MAX_BATCH).map(|_| s.open()).collect();
    for &id in &ids {
        load_account(&s, id);
    }
    s.at(START_TIME + RES);
    for &id in &ids {
        bracket_account(&s, id);
    }
    // Each account 16 ticks behind: the batch reaches all eight and spends
    // the whole tick budget, so it pays for every account's reads and writes.
    let each = u64::from(MAX_TICKS / MAX_BATCH);
    s.at(START_TIME + RES + each * RES);
    s.env.cost_estimate().budget().reset_unlimited();
    let mut batch = vec![&s.env];
    for &id in &ids {
        batch.push_back(id);
    }
    let reports = s.client().advance_many(&batch, &u64::MAX);
    half_is_free(&s.env, "advance_many of 8 accounts, 16 ticks each");
    // The batch shares one call's tick budget: it never walks more ticks than
    // one advance.
    let ticks: u32 = reports.iter().map(|r| r.ticks).sum();
    assert_eq!(reports.len() as usize, ids.len());
    assert!(ticks <= MAX_TICKS, "{ticks}");
}

/// Bytes of the contract events recorded by the last call (XDR, as the
/// network counts them against its per-transaction limit).
fn event_bytes(s: &Setup) -> (usize, usize) {
    use soroban_sdk::xdr::{Limits as XdrLimits, WriteXdr};
    let all = s.env.events().all();
    let evs = all.events();
    let bytes = evs
        .iter()
        .map(|e| e.to_xdr(XdrLimits::none()).unwrap().len())
        .sum();
    (evs.len(), bytes)
}

/// The network refuses a transaction whose events exceed 16 KiB. The
/// heaviest calls we can build: full accounts (5 positions, each with a stop
/// loss and take profit and a close order) that reach a crash tick where
/// every close fills, every bracket is cancelled and the account halts.
/// One account per `advance`, then eight in one `advance_many`, which
/// share one call's event budget.
#[test]
fn the_heaviest_calls_stay_under_the_event_size_limit() {
    const LIMIT: usize = 16_384;
    let mut btc = flat(40);
    let mut eth = flat(40);
    // A 40 % move against every position from tick 8 on.
    for k in 8..40 {
        btc[k] = 60 * P;
        eth[k] = 160 * P;
    }
    let s = Setup::new(&btc, &eth);
    let c = s.client();
    let full = || {
        s.at(START_TIME);
        let id = s.open();
        load_account(&s, id);
        s.at(START_TIME + RES);
        bracket_account(&s, id);
        // Closes active from the crash tick.
        s.at(START_TIME + 7 * RES + 1);
        for position in 1..=5u32 {
            c.place(&s.owner, &id, &OrderReq::Close(position));
        }
        let st = c.state(&id);
        assert_eq!((st.positions.len(), st.orders.len()), (5, 10));
        id
    };
    let a = full();
    s.at(START_TIME + 9 * RES);
    let r = c.advance(&a, &u64::MAX);
    let (n, bytes) = event_bytes(&s);
    std::println!(
        "advance into the crash: {n} events, {bytes} bytes; {:?}",
        r.status
    );
    // The scenario must reach the halt, the call that emits the most.
    assert_eq!(r.status, Status::Halted);
    assert!(n >= 10 && bytes < LIMIT / 2, "{n} events, {bytes} bytes");

    s.env.cost_estimate().budget().reset_unlimited();
    let ids: std::vec::Vec<u64> = (0..MAX_BATCH).map(|_| full()).collect();
    s.at(START_TIME + 9 * RES);
    let mut batch = Vec::new(&s.env);
    for id in &ids {
        batch.push_back(*id);
    }
    let reports = c.advance_many(&batch, &u64::MAX);
    let (n, bytes) = event_bytes(&s);
    std::println!("advance_many of {MAX_BATCH} into the crash: {n} events, {bytes} bytes");
    assert!(n as u32 <= MAX_EVENTS - INTENT_EVENTS, "{n} events");
    assert!(bytes < LIMIT * 3 / 4, "{bytes} bytes");
    // It stops where the events end, and does not write the accounts after that.
    assert!((1..MAX_BATCH).contains(&reports.len()));
    assert!(reports.iter().all(|r| r.ticks > 0 && !r.more));
}
