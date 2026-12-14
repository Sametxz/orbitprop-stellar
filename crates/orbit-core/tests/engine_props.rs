//! Property tests for the engine's core invariant: an account's state is a
//! pure function of (intents with their ledger times) and (price series).
//! Keepers and other callers change only timing, never outcomes.

use orbit_core::engine::{
    next_tick, Account, CancelReason, Config, Event, OrderKind, Status, MAX_MARKETS,
};
use orbit_core::pnl::Side;
use orbit_core::risk::RiskParams;
use proptest::prelude::*;

const RES: u64 = 10;
const T0: u64 = 1_700_000_000; // aligned to RES
const TICKS: u64 = 60;
const END: u64 = T0 + TICKS * RES;
const START: i128 = 1_000_000;
const MARKETS: u32 = 2;

fn config() -> Config {
    let mut leverage = [1; MAX_MARKETS];
    leverage[0] = 5;
    leverage[1] = 2;
    Config {
        risk: RiskParams {
            start: START,
            daily_bps: 300,
            trail_bps: 200,
        },
        fee_ppm: 450,
        max_positions: 3,
        max_fill_delay_ticks: 2,
        resolution: RES,
        markets: MARKETS,
        leverage,
    }
}

#[derive(Clone, Debug)]
enum Intent {
    Open {
        market: u32,
        side: Side,
        notional: i128,
    },
    /// Close the n-th open position (by id), if any.
    CloseNth(usize),
    /// Cancel the n-th live order (by id), if any.
    CancelNth(usize),
}

#[derive(Clone, Debug)]
struct Scenario {
    /// `series[m][k]` is market m's price at tick `T0 + k * RES`.
    series: Vec<Vec<Option<i128>>>,
    /// `(time, intent)`, sorted by time.
    intents: Vec<(u64, Intent)>,
    /// Seconds after a tick before the oracle publishes its price.
    lag: u64,
}

impl Scenario {
    fn price(&self, m: u32, t: u64) -> Option<i128> {
        if t < T0 {
            return None;
        }
        let k = ((t - T0) / RES) as usize;
        self.series.get(m as usize)?.get(k).copied().flatten()
    }

    /// The price as an oracle shows it at time `now`: not yet published
    /// until `t + lag`.
    fn price_at(&self, m: u32, t: u64, now: u64) -> Option<i128> {
        if t + self.lag > now {
            return None;
        }
        self.price(m, t)
    }

    /// Last time whose ticks are final at `now` (what the venue advances to).
    fn final_until(&self, now: u64) -> u64 {
        now.saturating_sub(self.lag)
    }
}

/// Everything observable from one run.
#[derive(Clone, Debug, PartialEq)]
enum Log {
    Event(Event),
    Placed {
        at: u64,
        result: Result<(u32, u64), String>,
    },
    CancelAsked {
        at: u64,
        order: u32,
        ok: bool,
    },
}

#[derive(Clone, Copy, Debug)]
enum Mode {
    /// Advance only when an intent arrives and at the end.
    Lazy,
    /// Also advance at keeper times, with small tick limits.
    Keeper,
    /// Reference: no idle skipping, no limits.
    Stepwise,
}

fn settle(
    acc: &mut Account,
    cfg: &Config,
    sc: &Scenario,
    now: u64,
    mode: Mode,
    max_ticks: u32,
    log: &mut Vec<Log>,
) {
    let until = sc.final_until(now);
    loop {
        let mut sink = |e| log.push(Log::Event(e));
        let report = match mode {
            Mode::Stepwise => {
                acc.advance_stepwise(cfg, until, |m, t| sc.price_at(m, t, now), &mut sink)
            }
            _ => acc.advance(
                cfg,
                until,
                max_ticks,
                64,
                |m, t| sc.price_at(m, t, now),
                &mut sink,
            ),
        }
        .unwrap();
        if !report.more {
            break;
        }
    }
}

fn run(sc: &Scenario, keepers: &[(u64, u32)], mode: Mode) -> (Account, Vec<Log>) {
    let cfg = config();
    let mut acc = Account::open(&cfg, T0).unwrap();
    let mut log = Vec::new();

    // Merge keeper calls (first at equal times) and intents into one timeline.
    let mut timeline: Vec<(u64, u8, usize)> = Vec::new();
    if matches!(mode, Mode::Keeper) {
        timeline.extend(keepers.iter().enumerate().map(|(i, (t, _))| (*t, 0, i)));
    }
    timeline.extend(sc.intents.iter().enumerate().map(|(i, (t, _))| (*t, 1, i)));
    timeline.sort();

    for (at, kind, i) in timeline {
        if kind == 0 {
            // A keeper: one bounded call, maybe leaving work for later.
            let max_ticks = keepers[i].1;
            let mut sink = |e| log.push(Log::Event(e));
            let until = sc.final_until(at);
            acc.advance(
                &cfg,
                until,
                max_ticks,
                64,
                |m, t| sc.price_at(m, t, at),
                &mut sink,
            )
            .unwrap();
            continue;
        }
        // An intent: settle-on-touch first, then act.
        let small = if matches!(mode, Mode::Keeper) {
            3
        } else {
            u32::MAX
        };
        settle(&mut acc, &cfg, sc, at, mode, small, &mut log);
        match &sc.intents[i].1 {
            Intent::Open {
                market,
                side,
                notional,
            } => {
                let kind = OrderKind::Open {
                    market: *market,
                    side: *side,
                    notional: *notional,
                };
                let result = acc.place(&cfg, kind, at).map_err(|e| format!("{e:?}"));
                log.push(Log::Placed { at, result });
            }
            Intent::CloseNth(n) => {
                let mut ids: Vec<u32> = acc.positions.iter().flatten().map(|p| p.id).collect();
                ids.sort();
                if let Some(id) = ids.get(*n) {
                    let kind = OrderKind::Close { position: *id };
                    let result = acc.place(&cfg, kind, at).map_err(|e| format!("{e:?}"));
                    log.push(Log::Placed { at, result });
                }
            }
            Intent::CancelNth(n) => {
                let mut ids: Vec<u32> = acc.orders.iter().flatten().map(|o| o.id).collect();
                ids.sort();
                if let Some(id) = ids.get(*n) {
                    let result = acc.cancel(&cfg, *id, at);
                    log.push(Log::CancelAsked {
                        at,
                        order: *id,
                        ok: result.is_ok(),
                    });
                    if let Ok(Some(e)) = result {
                        log.push(Log::Event(e));
                    }
                }
            }
        }
    }
    let small = if matches!(mode, Mode::Keeper) {
        5
    } else {
        u32::MAX
    };
    settle(&mut acc, &cfg, sc, END + sc.lag, mode, small, &mut log);
    (acc, log)
}

fn series() -> impl Strategy<Value = Vec<Option<i128>>> {
    prop::collection::vec(
        (-600i128..=600, prop::bool::weighted(0.3)),
        TICKS as usize + 1,
    )
    .prop_map(|steps| {
        let mut px = 100_000i128;
        steps
            .into_iter()
            .map(|(d, gap)| {
                px = (px + d).max(1_000);
                if gap {
                    None
                } else {
                    Some(px)
                }
            })
            .collect()
    })
}

fn intent() -> impl Strategy<Value = Intent> {
    prop_oneof![
        3 => (0..MARKETS, prop_oneof![Just(Side::Long), Just(Side::Short)], 1_000i128..=1_200_000)
            .prop_map(|(market, side, notional)| Intent::Open { market, side, notional }),
        2 => (0usize..3).prop_map(Intent::CloseNth),
        1 => (0usize..4).prop_map(Intent::CancelNth),
    ]
}

fn scenario() -> impl Strategy<Value = Scenario> {
    (
        prop::collection::vec(series(), MARKETS as usize),
        prop::collection::vec((0..TICKS * RES / 3, intent()), 0..14),
        prop_oneof![Just(0u64), Just(1), Just(9), Just(10), Just(25), Just(47)],
    )
        .prop_map(|(series, mut intents, lag)| {
            intents.sort_by_key(|(t, _)| *t);
            Scenario {
                series,
                intents: intents.into_iter().map(|(t, i)| (T0 + t, i)).collect(),
                lag,
            }
        })
}

fn keepers() -> impl Strategy<Value = Vec<(u64, u32)>> {
    prop::collection::vec((0..TICKS * RES, 1u32..4), 0..20).prop_map(|mut v| {
        v.sort();
        v.into_iter().map(|(t, n)| (T0 + t, n)).collect()
    })
}

fn events(log: &[Log]) -> impl Iterator<Item = &Event> {
    log.iter().filter_map(|l| match l {
        Log::Event(e) => Some(e),
        _ => None,
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// Path independence: who advances, when, and in how many pieces does
    /// not change the final state or the event history. Skipping idle
    /// stretches matches stepping through every tick. The oracle publishes
    /// each tick `lag` seconds late; callers advance only over final ticks.
    #[test]
    fn path_independence(sc in scenario(), ks in keepers()) {
        let (lazy, lazy_log) = run(&sc, &ks, Mode::Lazy);
        let (keeper, keeper_log) = run(&sc, &ks, Mode::Keeper);
        let (step, step_log) = run(&sc, &ks, Mode::Stepwise);
        prop_assert_eq!(&lazy, &keeper);
        prop_assert_eq!(&lazy_log, &keeper_log);
        prop_assert_eq!(&lazy, &step);
        prop_assert_eq!(&lazy_log, &step_log);
    }

    /// Advancing again over the same range does nothing.
    #[test]
    fn idempotent(sc in scenario()) {
        let cfg = config();
        let (mut acc, _) = run(&sc, &[], Mode::Lazy);
        let before = acc;
        let mut emitted = 0;
        let r = acc.advance(&cfg, END, u32::MAX, u32::MAX, |m, t| sc.price(m, t), |_| emitted += 1).unwrap();
        prop_assert_eq!(r.ticks, 0);
        prop_assert_eq!(emitted, 0);
        prop_assert_eq!(acc, before);
    }

    /// Balance conservation: every change of balance is a realised PnL or a fee.
    #[test]
    fn balance_conservation(sc in scenario()) {
        let (acc, log) = run(&sc, &[], Mode::Lazy);
        let mut expected = START;
        for e in events(&log) {
            if let Event::Filled { realized, fee, .. } = e {
                expected += realized - fee;
            }
        }
        prop_assert_eq!(acc.balance, expected);
    }

    /// A halt closes every position and cancels every order, at the halt tick,
    /// and nothing fills afterwards.
    #[test]
    fn halt_closes_everything(sc in scenario()) {
        let (acc, log) = run(&sc, &[], Mode::Lazy);
        let halt_tick = events(&log).find_map(|e| match e {
            Event::Halted { tick, .. } => Some(*tick),
            _ => None,
        });
        match halt_tick {
            Some(h) => {
                prop_assert_eq!(acc.status, Status::Halted);
                prop_assert_eq!(acc.open_positions(), 0);
                prop_assert!(acc.orders.iter().all(Option::is_none));
                for e in events(&log) {
                    if let Event::Filled { tick, .. } = e {
                        prop_assert!(*tick <= h);
                    }
                }
            }
            None => prop_assert_eq!(acc.status, Status::Active),
        }
    }

    /// No order fills at a tick that was already known when it was placed, and
    /// a cancel only affects ticks after the time it was asked for.
    #[test]
    fn intents_only_affect_the_future(sc in scenario()) {
        let (_, log) = run(&sc, &[], Mode::Lazy);
        let mut placed_at = std::collections::HashMap::new();
        let mut cancel_from = std::collections::HashMap::new();
        for l in &log {
            match l {
                Log::Placed { at, result: Ok((id, active_from)) } => {
                    prop_assert_eq!(*active_from, next_tick(*at, RES).unwrap());
                    placed_at.insert(*id, *at);
                }
                Log::CancelAsked { at, order, ok: true } => {
                    cancel_from.insert(*order, next_tick(*at, RES).unwrap());
                }
                Log::Event(Event::Filled { order, tick, .. }) if *order != 0 => {
                    prop_assert!(*tick > placed_at[order], "filled at a known price");
                    if let Some(from) = cancel_from.get(order) {
                        prop_assert!(*tick < *from, "filled after its cancel took effect");
                    }
                }
                Log::Event(Event::Cancelled { order, reason: CancelReason::User, tick }) => {
                    prop_assert_eq!(Some(tick), cancel_from.get(order));
                }
                _ => {}
            }
        }
    }

    /// First touch: a market order fills at the first tick from its active
    /// tick on at which every price it needs exists (unless margin cancels it).
    #[test]
    fn market_fills_at_first_priced_tick(sc in scenario()) {
        let (_, log) = run(&sc, &[], Mode::Lazy);
        let mut active = std::collections::HashMap::new();
        for l in &log {
            match l {
                Log::Placed { result: Ok((id, from)), .. } => {
                    active.insert(*id, *from);
                }
                Log::Event(Event::Filled { order, market, tick, closing: false, .. }) => {
                    let from = active[order];
                    // Every earlier tick in [from, tick) lacked this market's price
                    // or a price of an open position (then a PriceMissing was logged).
                    let waited = log.iter().filter(|x| matches!(x,
                        Log::Event(Event::PriceMissing { tick: t, .. }) if *t >= from && *t < *tick)).count();
                    let gap_ticks = ((*tick - from) / RES) as usize;
                    prop_assert!(waited >= gap_ticks, "order {order} skipped a priced tick");
                    prop_assert!(sc.price(*market, *tick).is_some());
                }
                _ => {}
            }
        }
    }
}
