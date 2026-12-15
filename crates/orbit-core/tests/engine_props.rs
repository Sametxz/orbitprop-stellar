//! Property tests for the engine's core invariant: an account's state is a
//! pure function of (intents with their ledger times) and (price series).
//! Keepers and other callers change only timing, never outcomes.
//!
//! Scenarios draw the account config too (resolution, risk limits, fees,
//! leverage 1..100, slot and delay limits), prices from small to near
//! [`MAX_PRICE`] with gaps and unusable values, notionals up to and past
//! [`MAX_NOTIONAL`], and intents over the whole window. Windows at the larger
//! resolutions cross a UTC midnight, so the day roll and the daily floor are
//! exercised; [`coverage`] checks that the interesting paths are reached.
//! Limit and stop entries and brackets get prices near the market at the
//! time they are made, so they trigger, gap and get replaced.

use std::collections::HashMap;

use orbit_core::engine::{
    next_tick, Account, CancelReason, Config, EngineError, Event, IntentKind, OrderKind, Status,
    Submitted, MAX_EVENTS_PER_TICK, MAX_MARKETS, MAX_NOTIONAL, MAX_PRICE, MAX_START, MAX_VALUE,
};
use orbit_core::margin::{required_margin, MAX_LEVERAGE};
use orbit_core::pnl::{fill_fee, pnl, Side};
use orbit_core::risk::{day_of, Breach, RiskParams};
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;

/// Aligned to every resolution used below and 79,800 s into its UTC day, so
/// windows at 300 s and 600 s resolution cross midnight.
const T0: u64 = 1_699_999_800;
const TICKS: u64 = 60;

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
    /// Close or cancel an id that may not exist.
    CloseId(u32),
    CancelId(u32),
    /// A limit (or stop) entry `rel` per mille from the last known price.
    Entry {
        stop: bool,
        market: u32,
        side: Side,
        notional: i128,
        rel: i128,
    },
    /// Brackets on the n-th position or pending entry (by id), per mille
    /// from the last known price; `None` leaves that side out.
    Brackets {
        nth: usize,
        sl: Option<i128>,
        tp: Option<i128>,
    },
}

#[derive(Clone, Debug)]
struct Scenario {
    cfg: Config,
    /// `series[m][k]` is market m's raw oracle value at tick `T0 + k * res`;
    /// it may be missing or unusable.
    series: Vec<Vec<Option<i128>>>,
    /// `(time, intent)`, sorted by time.
    intents: Vec<(u64, Intent)>,
    /// Seconds after a tick before the oracle publishes its price.
    lag: u64,
    /// Event budget per advance call.
    max_events: u32,
}

impl Scenario {
    fn res(&self) -> u64 {
        self.cfg.resolution
    }

    fn end(&self) -> u64 {
        T0 + TICKS * self.res()
    }

    fn price(&self, m: u32, t: u64) -> Option<i128> {
        if t < T0 {
            return None;
        }
        let k = ((t - T0) / self.res()) as usize;
        self.series.get(m as usize)?.get(k).copied().flatten()
    }

    /// A price the engine accepts.
    fn usable(&self, m: u32, t: u64) -> Option<i128> {
        self.price(m, t).filter(|p| (1..=MAX_PRICE).contains(p))
    }

    /// The last usable price of market `m` at or before `t` (or the first
    /// one), moved by `rel` per mille and kept in range.
    fn near(&self, m: u32, t: u64, rel: i128) -> i128 {
        let k = ((t.max(T0) - T0) / self.res()) as usize;
        let s = &self.series[m as usize];
        let usable = |p: &Option<i128>| p.filter(|p| (1..=MAX_PRICE).contains(p));
        let base = s[..=k.min(s.len() - 1)]
            .iter()
            .rev()
            .find_map(usable)
            .or_else(|| s.iter().find_map(usable))
            .unwrap_or(1_000);
        (base / 1000 * (1000 + rel)).clamp(1, MAX_PRICE)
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

/// What an intent led to, however it was applied (at once or from the queue).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Accepted {
    Order {
        id: u32,
        kind: OrderKind,
        active_from: u64,
    },
    Cancel {
        order: u32,
    },
}

/// Everything observable from one run.
#[derive(Clone, Debug, PartialEq)]
enum Log {
    Event(Event),
    Intent {
        at: u64,
        result: Result<Accepted, EngineError>,
    },
}

fn record(log: &mut Vec<Log>, e: Event) {
    log.push(match e {
        Event::Placed {
            order,
            kind,
            active_from,
            at,
        } => Log::Intent {
            at,
            result: Ok(Accepted::Order {
                id: order,
                kind,
                active_from,
            }),
        },
        Event::CancelAccepted { order, at } => Log::Intent {
            at,
            result: Ok(Accepted::Cancel { order }),
        },
        Event::Rejected { at, error } => Log::Intent {
            at,
            result: Err(error),
        },
        e => Log::Event(e),
    });
}

#[derive(Clone, Copy, Debug)]
enum Mode {
    /// Reference: settle fully before every intent, no keepers.
    Lazy,
    /// Keepers advance in bounded pieces; a trader call advances at most
    /// `touch` ticks first and leaves its intent queued if still behind.
    Keeper { touch: u32 },
    /// Like `Lazy`, without idle skipping or limits.
    Stepwise,
}

struct Runner<'a> {
    sc: &'a Scenario,
    mode: Mode,
    acc: Account,
    log: Vec<Log>,
    /// Intents rejected by the stateless checks; not part of the history.
    stateless: Vec<(u64, EngineError)>,
    queued: u32,
}

impl Runner<'_> {
    /// One bounded advance up to what is final at `now`.
    fn advance_once(&mut self, now: u64, max_ticks: u32) -> bool {
        let sc = self.sc;
        let until = sc.final_until(now);
        let log = &mut self.log;
        let report = match self.mode {
            Mode::Stepwise => self.acc.advance_stepwise(
                &sc.cfg,
                until,
                |m, t| sc.price_at(m, t, now),
                |e| record(log, e),
            ),
            _ => self.acc.advance(
                &sc.cfg,
                until,
                max_ticks,
                sc.max_events,
                |m, t| sc.price_at(m, t, now),
                |e| record(log, e),
            ),
        }
        .expect("advance never fails for a valid config");
        if !matches!(self.mode, Mode::Stepwise) {
            assert!(report.events <= sc.max_events, "event budget exceeded");
        }
        report.more
    }

    fn settle(&mut self, now: u64, max_ticks: u32) {
        while self.advance_once(now, max_ticks) {}
    }

    fn submit(&mut self, at: u64, kind: IntentKind) {
        let cfg = self.sc.cfg;
        let valid_at = self.sc.final_until(at);
        match self.acc.submit(&cfg, kind, at, valid_at) {
            Ok(Submitted::Placed { order, active_from }) => {
                let IntentKind::Place(kind) = kind else {
                    unreachable!()
                };
                self.log.push(Log::Intent {
                    at,
                    result: Ok(Accepted::Order {
                        id: order,
                        kind,
                        active_from,
                    }),
                })
            }
            Ok(Submitted::Cancelled(removed)) => {
                let IntentKind::Cancel(order) = kind else {
                    unreachable!()
                };
                self.log.push(Log::Intent {
                    at,
                    result: Ok(Accepted::Cancel { order }),
                });
                if let Some(e) = removed {
                    record(&mut self.log, e);
                }
            }
            Ok(Submitted::Queued { active_from }) => {
                assert_eq!(active_from, next_tick(at, cfg.resolution).unwrap());
                self.queued += 1;
            }
            Err(EngineError::QueueFull) => {
                // A venue would refuse the call; model the retry as a full
                // settle first.
                self.settle(at, u32::MAX);
                self.submit(at, kind);
            }
            Err(
                e @ (EngineError::UnknownMarket
                | EngineError::InvalidAmount
                | EngineError::InvalidPrice),
            ) => self.stateless.push((at, e)),
            Err(e) => self.log.push(Log::Intent { at, result: Err(e) }),
        }
    }
}

struct Outcome {
    acc: Account,
    log: Vec<Log>,
    stateless: Vec<(u64, EngineError)>,
    queued: u32,
}

/// The reference run. `CloseNth` / `CancelNth` are resolved against the
/// settled state; the resolved plan is returned for the other modes.
fn reference(sc: &Scenario) -> (Outcome, Vec<(u64, IntentKind)>) {
    let mut r = Runner {
        sc,
        mode: Mode::Lazy,
        acc: Account::open(&sc.cfg, T0).unwrap(),
        log: Vec::new(),
        stateless: Vec::new(),
        queued: 0,
    };
    let mut plan = Vec::new();
    for (at, intent) in &sc.intents {
        r.settle(*at, u32::MAX);
        let kind = match intent {
            Intent::Open {
                market,
                side,
                notional,
            } => Some(IntentKind::Place(OrderKind::Open {
                market: *market,
                side: *side,
                notional: *notional,
            })),
            Intent::CloseNth(n) => {
                let mut ids: Vec<u32> = r.acc.positions.iter().flatten().map(|p| p.id).collect();
                ids.sort();
                ids.get(*n)
                    .map(|id| IntentKind::Place(OrderKind::Close { position: *id }))
            }
            Intent::CancelNth(n) => {
                let mut ids: Vec<u32> = r.acc.orders.iter().flatten().map(|o| o.id).collect();
                ids.sort();
                ids.get(*n).map(|id| IntentKind::Cancel(*id))
            }
            Intent::CloseId(id) => Some(IntentKind::Place(OrderKind::Close { position: *id })),
            Intent::CancelId(id) => Some(IntentKind::Cancel(*id)),
            Intent::Entry {
                stop,
                market,
                side,
                notional,
                rel,
            } => {
                let m = *market % sc.cfg.markets;
                let price = sc.near(m, *at, *rel);
                let (market, side, notional) = (*market, *side, *notional);
                Some(IntentKind::Place(if *stop {
                    OrderKind::Stop {
                        market,
                        side,
                        notional,
                        price,
                    }
                } else {
                    OrderKind::Limit {
                        market,
                        side,
                        notional,
                        price,
                    }
                }))
            }
            Intent::Brackets { nth, sl, tp } => {
                let mut targets: Vec<(u32, u32)> = r
                    .acc
                    .positions
                    .iter()
                    .flatten()
                    .map(|p| (p.id, p.market))
                    .chain(
                        r.acc
                            .orders
                            .iter()
                            .flatten()
                            .filter_map(|o| Some((o.id, o.kind.opening()?.0))),
                    )
                    .collect();
                targets.sort();
                targets.get(*nth).map(|(id, m)| {
                    let m = *m % sc.cfg.markets;
                    IntentKind::Place(OrderKind::Brackets {
                        position: *id,
                        stop_loss: sl.map(|rel| sc.near(m, *at, rel)),
                        take_profit: tp.map(|rel| sc.near(m, *at, rel)),
                    })
                })
            }
        };
        if let Some(kind) = kind {
            r.submit(*at, kind);
            plan.push((*at, kind));
        }
    }
    r.settle(sc.end() + sc.lag, u32::MAX);
    let out = Outcome {
        acc: r.acc,
        log: r.log,
        stateless: r.stateless,
        queued: r.queued,
    };
    (out, plan)
}

fn replay(
    sc: &Scenario,
    plan: &[(u64, IntentKind)],
    keepers: &[(u64, u32)],
    mode: Mode,
) -> Outcome {
    let mut r = Runner {
        sc,
        mode,
        acc: Account::open(&sc.cfg, T0).unwrap(),
        log: Vec::new(),
        stateless: Vec::new(),
        queued: 0,
    };
    // Merge keeper calls (first at equal times) and intents into one timeline.
    let mut timeline: Vec<(u64, u8, usize)> = Vec::new();
    if matches!(mode, Mode::Keeper { .. }) {
        timeline.extend(keepers.iter().enumerate().map(|(i, (t, _))| (*t, 0, i)));
    }
    timeline.extend(plan.iter().enumerate().map(|(i, (t, _))| (*t, 1, i)));
    timeline.sort();
    for (at, kind, i) in timeline {
        if kind == 0 {
            // A keeper: one bounded call, maybe leaving work for later.
            r.advance_once(at, keepers[i].1);
            continue;
        }
        match mode {
            Mode::Keeper { touch } => {
                r.advance_once(at, touch);
            }
            _ => r.settle(at, u32::MAX),
        }
        r.submit(at, plan[i].1);
    }
    let end_ticks = if matches!(mode, Mode::Keeper { .. }) {
        5
    } else {
        u32::MAX
    };
    r.settle(sc.end() + sc.lag, end_ticks);
    Outcome {
        acc: r.acc,
        log: r.log,
        stateless: r.stateless,
        queued: r.queued,
    }
}

fn config() -> impl Strategy<Value = Config> {
    (
        prop_oneof![Just(10u64), Just(300), Just(600)],
        prop_oneof![Just(1_000i128), Just(1_000_000), Just(MAX_START)],
        prop_oneof![Just(50u32), Just(300), Just(10_000)],
        prop_oneof![Just(20u32), Just(200), Just(9_999)],
        prop_oneof![Just(0u32), Just(450), Just(50_000)],
        1u32..=5,
        0u32..=3,
        1u32..=3,
        prop::collection::vec(
            prop_oneof![Just(1u32), Just(2), Just(5), Just(MAX_LEVERAGE)],
            MAX_MARKETS,
        ),
    )
        .prop_map(
            |(
                resolution,
                start,
                daily_bps,
                trail_bps,
                fee_ppm,
                max_positions,
                delay,
                markets,
                lev,
            )| {
                let mut leverage = [1; MAX_MARKETS];
                leverage.copy_from_slice(&lev);
                Config {
                    risk: RiskParams {
                        start,
                        daily_bps,
                        trail_bps,
                    },
                    fee_ppm,
                    max_positions,
                    max_fill_delay_ticks: delay,
                    resolution,
                    markets,
                    leverage,
                }
            },
        )
}

fn series() -> impl Strategy<Value = Vec<Option<i128>>> {
    (
        prop_oneof![Just(1_000i128), Just(100_000), Just(MAX_PRICE / 10)],
        prop::collection::vec(
            (
                -40i128..=40,
                prop_oneof![
                    20 => Just(0u8), // a price
                    6 => Just(1),    // missing
                    1 => Just(2),    // unusable value
                ],
                prop_oneof![Just(0i128), Just(-5), Just(MAX_PRICE + 1)],
            ),
            TICKS as usize + 1,
        ),
    )
        .prop_map(|(base, steps)| {
            let mut px = base;
            steps
                .into_iter()
                .map(|(d, kind, junk)| {
                    px = (px * (1000 + d) / 1000).clamp(1, MAX_PRICE);
                    match kind {
                        0 => Some(px),
                        1 => None,
                        _ => Some(junk),
                    }
                })
                .collect()
        })
}

fn intent(markets: u32, start: i128) -> impl Strategy<Value = Intent> {
    let side = || prop_oneof![Just(Side::Long), Just(Side::Short)];
    prop_oneof![
        6 => (0..markets, side(), 1i128..=600)
            .prop_map(move |(market, side, pct)| Intent::Open {
                market,
                side,
                notional: (start / 100 * pct).max(1),
            }),
        1 => (0..markets + 1, side(), prop_oneof![
                Just(MAX_NOTIONAL), Just(MAX_NOTIONAL + 1), Just(0i128), Just(-1), Just(1)
            ])
            .prop_map(|(market, side, notional)| Intent::Open { market, side, notional }),
        3 => (0usize..3).prop_map(Intent::CloseNth),
        2 => (0usize..4).prop_map(Intent::CancelNth),
        1 => (0u32..12).prop_map(Intent::CloseId),
        1 => (0u32..12).prop_map(Intent::CancelId),
        4 => (any::<bool>(), 0..markets, side(), 1i128..=400, -30i128..=30)
            .prop_map(move |(stop, market, side, pct, rel)| Intent::Entry {
                stop,
                market,
                side,
                notional: (start / 100 * pct).max(1),
                rel,
            }),
        4 => (
                0usize..3,
                prop::option::weighted(0.8, -40i128..=40),
                prop::option::weighted(0.8, -40i128..=40),
            )
            .prop_map(|(nth, sl, tp)| Intent::Brackets { nth, sl, tp }),
    ]
}

fn scenario() -> impl Strategy<Value = Scenario> {
    config().prop_flat_map(|cfg| {
        let res = cfg.resolution;
        (
            prop::collection::vec(series(), cfg.markets as usize),
            prop::collection::vec((0..TICKS * res, intent(cfg.markets, cfg.risk.start)), 0..16),
            prop_oneof![
                Just(0u64),
                Just(1),
                Just(res - 1),
                Just(res),
                Just(3 * res + 7)
            ],
            prop_oneof![Just(MAX_EVENTS_PER_TICK), Just(64), Just(u32::MAX)],
        )
            .prop_map(move |(series, mut intents, lag, max_events)| {
                intents.sort_by_key(|(t, _)| *t);
                Scenario {
                    cfg,
                    series,
                    intents: intents.into_iter().map(|(t, i)| (T0 + t, i)).collect(),
                    lag,
                    max_events,
                }
            })
    })
}

/// Keeper calls as offsets into the window (scaled by the resolution later).
fn keepers() -> impl Strategy<Value = Vec<(u64, u32)>> {
    prop::collection::vec((0..TICKS * 600, 0u32..4), 0..24)
}

fn keeper_times(sc: &Scenario, ks: &[(u64, u32)]) -> Vec<(u64, u32)> {
    let mut v: Vec<(u64, u32)> = ks
        .iter()
        .map(|(t, n)| (T0 + t * sc.res() / 600, *n))
        .collect();
    v.sort();
    v
}

fn events(log: &[Log]) -> impl Iterator<Item = &Event> {
    log.iter().filter_map(|l| match l {
        Log::Event(e) => Some(e),
        _ => None,
    })
}

/// Every accepted order's kind, by id.
fn kinds(log: &[Log]) -> HashMap<u32, OrderKind> {
    log.iter()
        .filter_map(|l| match l {
            Log::Intent {
                result: Ok(Accepted::Order { id, kind, .. }),
                ..
            } => Some((*id, *kind)),
            _ => None,
        })
        .collect()
}

/// The fill price an order may have at a tick with usable price `mark`
/// (T3), or `None` if it must not fill there.
fn expected_fill(kind: &OrderKind, side: Side, mark: i128) -> Option<i128> {
    let long = side == Side::Long;
    match *kind {
        OrderKind::Open { .. } | OrderKind::Close { .. } => Some(mark),
        OrderKind::Limit { price, .. } => {
            ((long && mark <= price) || (!long && mark >= price)).then_some(price)
        }
        OrderKind::Stop { price, .. } => {
            ((long && mark >= price) || (!long && mark <= price)).then_some(mark)
        }
        OrderKind::Brackets {
            stop_loss,
            take_profit,
            ..
        } => {
            let hit_sl = stop_loss.is_some_and(|sl| (long && mark <= sl) || (!long && mark >= sl));
            let hit_tp =
                take_profit.is_some_and(|tp| (long && mark >= tp) || (!long && mark <= tp));
            if hit_sl {
                Some(mark)
            } else if hit_tp {
                take_profit
            } else {
                None
            }
        }
    }
}

/// Rebuild positions and balance from the event history and check the
/// account-level invariants at every fill.
fn check_history(sc: &Scenario, out: &Outcome) -> Result<(), TestCaseError> {
    let cfg = &sc.cfg;
    let kinds = kinds(&out.log);
    let mut balance = cfg.risk.start;
    let mut positions: HashMap<u32, (u32, Side, i128, i128)> = HashMap::new();
    let mut halted = false;
    for e in events(&out.log) {
        match *e {
            Event::Filled {
                order,
                position,
                market,
                side,
                notional,
                price,
                tick,
                fee,
                realized,
                closing,
            } => {
                prop_assert_eq!(fee, fill_fee(notional, cfg.fee_ppm).unwrap());
                // Every fill is at the price its kind allows at that tick.
                let mark = sc.usable(market, tick).expect("fills need a usable price");
                let expected = if order == 0 {
                    Some(mark)
                } else {
                    expected_fill(&kinds[&order], side, mark)
                };
                prop_assert_eq!(Some(price), expected, "fill price of order {}", order);
                if closing {
                    let (m, s, n, entry) = positions
                        .remove(&position)
                        .expect("closing an open position");
                    prop_assert_eq!((m, s, n), (market, side, notional));
                    prop_assert_eq!(realized, pnl(side, notional, entry, price).unwrap());
                    balance = balance
                        .saturating_add(realized)
                        .saturating_sub(fee)
                        .clamp(-MAX_VALUE, MAX_VALUE);
                } else {
                    prop_assert!(!halted);
                    prop_assert_eq!(realized, 0);
                    balance = balance.saturating_sub(fee).clamp(-MAX_VALUE, MAX_VALUE);
                    positions.insert(position, (market, side, notional, price));
                    prop_assert!(
                        positions.len() <= cfg.max_positions as usize,
                        "slots exceeded"
                    );
                    // Equity right after an open covers the margin of every position.
                    let mut equity = balance;
                    let mut used = 0i128;
                    for (m, s, n, entry) in positions.values() {
                        let mark = sc
                            .usable(*m, tick)
                            .expect("every position priced at a fill");
                        equity = equity.saturating_add(pnl(*s, *n, *entry, mark).unwrap());
                        used += required_margin(*n, cfg.leverage[*m as usize]).unwrap();
                    }
                    prop_assert!(
                        equity.clamp(-MAX_VALUE, MAX_VALUE) >= used,
                        "open left equity below margin"
                    );
                }
            }
            Event::Halted { .. } => halted = true,
            _ => {}
        }
    }
    prop_assert_eq!(out.acc.balance, balance);
    prop_assert_eq!(out.acc.open_positions(), positions.len());
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// Path independence: who advances, when, in how many pieces, and how far
    /// a trader call had advanced before its intent does not change the final
    /// state or the history. Skipping idle stretches matches stepping through
    /// every tick. The oracle publishes each tick `lag` seconds late; callers
    /// advance only over final ticks. Also: advance never fails and stays
    /// within its event budget (checked inside the runs).
    #[test]
    fn path_independence(sc in scenario(), ks in keepers(), touch in 0u32..4) {
        let (lazy, plan) = reference(&sc);
        let ks = keeper_times(&sc, &ks);
        let again = replay(&sc, &plan, &[], Mode::Lazy);
        let keeper = replay(&sc, &plan, &ks, Mode::Keeper { touch });
        let step = replay(&sc, &plan, &[], Mode::Stepwise);
        prop_assert_eq!(&lazy.acc, &again.acc);
        prop_assert_eq!(&lazy.log, &again.log);
        for other in [&keeper, &step] {
            prop_assert_eq!(&lazy.acc, &other.acc);
            prop_assert_eq!(&lazy.log, &other.log);
            prop_assert_eq!(&lazy.stateless, &other.stateless);
        }
        prop_assert!(lazy.acc.intents.iter().all(Option::is_none));
    }

    /// Advancing again over the same range does nothing.
    #[test]
    fn idempotent(sc in scenario()) {
        let (out, _) = reference(&sc);
        let mut acc = out.acc;
        let before = acc;
        let mut emitted = 0;
        let r = acc.advance(&sc.cfg, sc.end(), u32::MAX, u32::MAX, |m, t| sc.price(m, t), |_| emitted += 1).unwrap();
        prop_assert_eq!(r.ticks, 0);
        prop_assert_eq!(emitted, 0);
        prop_assert_eq!(acc, before);
    }

    /// The history explains the state: every balance change is a realised PnL
    /// or a fee, fills use usable prices, slots are respected, and equity
    /// covers the margin right after every open.
    #[test]
    fn history_explains_state(sc in scenario()) {
        let (out, _) = reference(&sc);
        check_history(&sc, &out)?;
    }

    /// A halt closes every position and cancels every order, at the halt tick,
    /// and nothing fills afterwards. Equity at the halt is below a floor.
    #[test]
    fn halt_closes_everything(sc in scenario()) {
        let (out, _) = reference(&sc);
        let acc = out.acc;
        let halt = events(&out.log).find_map(|e| match e {
            Event::Halted { tick, equity, breach } => Some((*tick, *equity, *breach)),
            _ => None,
        });
        match halt {
            Some((h, equity, breach)) => {
                prop_assert_eq!(acc.status, Status::Halted);
                prop_assert_eq!(acc.open_positions(), 0);
                prop_assert!(acc.orders.iter().all(Option::is_none));
                if breach == Breach::Trailing {
                    prop_assert!(equity < acc.risk.floor);
                }
                for e in events(&out.log) {
                    if let Event::Filled { tick, .. } = e {
                        prop_assert!(*tick <= h);
                    }
                }
            }
            None => prop_assert_eq!(acc.status, Status::Active),
        }
    }

    /// No order fills at a tick that was already known when it was made, and
    /// a cancel only affects ticks after the time it was made.
    #[test]
    fn intents_only_affect_the_future(sc in scenario()) {
        let (out, _) = reference(&sc);
        let res = sc.res();
        let mut placed_at = HashMap::new();
        let mut cancel_from = HashMap::new();
        // Latest brackets per position: new brackets cancel them from their tick.
        let mut brackets = HashMap::new();
        for l in &out.log {
            match l {
                Log::Intent { at, result: Ok(Accepted::Order { id, kind, active_from }) } => {
                    prop_assert_eq!(*active_from, next_tick(*at, res).unwrap());
                    placed_at.insert(*id, *at);
                    if let OrderKind::Brackets { position, .. } = kind {
                        if let Some(old) = brackets.insert(*position, *id) {
                            cancel_from.entry(old).or_insert(*active_from);
                        }
                    }
                }
                Log::Intent { at, result: Ok(Accepted::Cancel { order }) } => {
                    cancel_from.insert(*order, next_tick(*at, res).unwrap());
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
        let (out, _) = reference(&sc);
        let res = sc.res();
        let mut active = HashMap::new();
        for l in &out.log {
            match l {
                Log::Intent { result: Ok(Accepted::Order { id, kind: OrderKind::Open { .. }, active_from }), .. } => {
                    active.insert(*id, *active_from);
                }
                Log::Event(Event::Filled { order, market, tick, closing: false, .. }) if active.contains_key(order) => {
                    let from = active[order];
                    let waited = out.log.iter().filter(|x| matches!(x,
                        Log::Event(Event::PriceMissing { tick: t, .. }) if *t >= from && *t < *tick)).count();
                    let gap_ticks = ((*tick - from) / res) as usize;
                    prop_assert!(waited >= gap_ticks, "order {} skipped a priced tick", order);
                    prop_assert!(sc.usable(*market, *tick).is_some());
                }
                _ => {}
            }
        }
    }
}

/// The generators reach the paths the properties are about.
#[test]
fn coverage() {
    let mut runner = TestRunner::deterministic();
    let strategy = (scenario(), keepers(), 0u32..4);
    let mut seen: HashMap<&str, u32> = HashMap::new();
    for _ in 0..1500 {
        let (sc, ks, touch) = strategy.new_tree(&mut runner).unwrap().current();
        let (out, plan) = reference(&sc);
        let keeper = replay(&sc, &plan, &keeper_times(&sc, &ks), Mode::Keeper { touch });
        let mut hit = |k| *seen.entry(k).or_default() += 1;
        if keeper.queued > 0 {
            hit("queued intent");
        }
        if out.acc.risk.day_index > day_of(T0) {
            hit("day roll");
        }
        if !out.stateless.is_empty() {
            hit("stateless reject");
        }
        let kinds = kinds(&out.log);
        for l in &out.log {
            if let Log::Event(Event::Filled {
                order,
                price,
                tick,
                market,
                ..
            }) = l
            {
                let gapped = sc.usable(*market, *tick) != Some(*price);
                match kinds.get(order) {
                    Some(OrderKind::Limit { .. }) => hit("limit entry"),
                    Some(OrderKind::Stop { .. }) => hit("stop entry"),
                    Some(OrderKind::Brackets { .. }) if gapped => hit("take profit"),
                    Some(OrderKind::Brackets { .. }) => hit("stop loss"),
                    _ => {}
                }
            }
            match l {
                Log::Event(Event::Cancelled {
                    reason: CancelReason::PositionGone,
                    ..
                }) => hit("position gone"),
                Log::Intent {
                    result: Err(EngineError::BracketsCrossed),
                    ..
                } => hit("crossed brackets"),
                _ => {}
            }
            match l {
                Log::Event(Event::Halted {
                    breach: Breach::Daily,
                    ..
                }) => hit("daily halt"),
                Log::Event(Event::Halted {
                    breach: Breach::Trailing,
                    ..
                }) => hit("trailing halt"),
                Log::Event(Event::Cancelled {
                    reason: CancelReason::Margin,
                    ..
                }) => hit("margin cancel"),
                Log::Event(Event::Cancelled {
                    reason: CancelReason::NoPrice,
                    ..
                }) => hit("no-price cancel"),
                Log::Event(Event::Cancelled {
                    reason: CancelReason::User,
                    ..
                }) => hit("user cancel"),
                Log::Event(Event::Filled {
                    closing: true,
                    order,
                    ..
                }) if *order != 0 => hit("close"),
                Log::Event(Event::Filled {
                    closing: false,
                    notional,
                    ..
                }) if *notional >= sc.cfg.risk.start => hit("leveraged open"),
                Log::Intent { result: Err(_), .. } => hit("stateful reject"),
                _ => {}
            }
        }
    }
    for k in [
        "queued intent",
        "day roll",
        "stateless reject",
        "daily halt",
        "trailing halt",
        "margin cancel",
        "no-price cancel",
        "user cancel",
        "close",
        "leveraged open",
        "stateful reject",
        "limit entry",
        "stop entry",
        "stop loss",
        "take profit",
        "position gone",
        "crossed brackets",
    ] {
        assert!(
            seen.get(k).copied().unwrap_or(0) >= 5,
            "{k} reached only {:?} times: {seen:?}",
            seen.get(k)
        );
    }
}
