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
//! time they are made, so they trigger, gap and get replaced. Some markets
//! die for good on the way, and some accounts expire when their trader does
//! nothing for long enough.

use std::collections::HashMap;

use ordeal_core::engine::{
    next_tick, tick_of, Account, CancelReason, Config, EngineError, Event, IntentKind, OrderKind,
    Status, Submitted, MAX_EVENTS_PER_TICK, MAX_MARKETS, MAX_NOTIONAL, MAX_PRICE, MAX_START,
    MAX_VALUE, STALE_SECS,
};
use ordeal_core::margin::{required_margin, MAX_LEVERAGE};
use ordeal_core::pnl::{fill_fee, pnl, Side};
use ordeal_core::risk::{self, day_of, Breach, RiskParams};
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use proptest::test_runner::TestRunner;

/// Aligned to every resolution used below and 79,200 s into its UTC day, so
/// windows at 300 s resolution and more cross midnight.
const T0: u64 = 1_699_999_200;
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
    /// Cancel the newest live order, if any.
    CancelNewest,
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

    /// The last price the engine accepts at or before tick `t`, and its tick.
    fn last(&self, m: u32, t: u64) -> Option<(i128, u64)> {
        (0..=(t - T0) / self.res())
            .rev()
            .map(|k| T0 + k * self.res())
            .find_map(|t| Some((self.usable(m, t)?, t)))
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
        cancel_from: u64,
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
        Event::CancelAccepted {
            order,
            cancel_from,
            at,
        } => Log::Intent {
            at,
            result: Ok(Accepted::Cancel { order, cancel_from }),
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
        // The loss limits are never switched off: an active account is inside
        // them, with every position at the last price its market had.
        let acc = &self.acc;
        if acc.status == Status::Active {
            for p in acc.positions.iter().flatten() {
                assert_eq!(sc.last(p.market, acc.cursor), Some((p.mark, p.marked_at)));
            }
            let equity = acc.equity().unwrap();
            let breach = risk::test(&acc.risk, &sc.cfg.risk, equity, acc.balance, acc.cursor);
            assert_eq!(breach, Ok(None), "active in breach");
        } else {
            assert_eq!(acc.open_positions(), 0);
            assert!(acc.orders.iter().all(Option::is_none));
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
            Ok(Submitted::Cancelled {
                cancel_from,
                removed,
            }) => {
                let IntentKind::Cancel(order) = kind else {
                    unreachable!()
                };
                assert_eq!(cancel_from, next_tick(at, cfg.resolution).unwrap());
                self.log.push(Log::Intent {
                    at,
                    result: Ok(Accepted::Cancel { order, cancel_from }),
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
            Intent::CancelNewest => {
                let ids = r.acc.orders.iter().flatten().map(|o| o.id);
                ids.max().map(IntentKind::Cancel)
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
        prop_oneof![Just(10u64), Just(300), Just(600), Just(7_200)],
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
        // In hundredths of a tick; mostly never.
        prop_oneof![2 => Just(0u64), 1 => 100..2_500u64],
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
                idle,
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
                    idle_secs: idle * resolution / 100,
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
        // The tick from which the market has no price any more; mostly none.
        prop_oneof![3 => Just(usize::MAX), 1 => 0..TICKS as usize / 2],
        // A calm market, in which an account lives longer.
        prop_oneof![2 => Just(1i128), 1 => Just(20)],
    )
        .prop_map(|(base, steps, dead, calm)| {
            let mut px = base;
            steps
                .into_iter()
                .enumerate()
                .map(|(k, (d, kind, junk))| {
                    px = (px * (1000 + d / calm) / 1000).clamp(1, MAX_PRICE);
                    match kind {
                        _ if k >= dead => None,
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
    let dying = (prop::bool::weighted(0.1), any::<bool>());
    (config(), dying).prop_flat_map(|(mut cfg, (dying, stopped))| {
        if dying {
            // A position in a market that dies, and a trader who wants out of
            // it: too rare otherwise, since few accounts live that long.
            cfg.resolution = 7_200;
            cfg.risk.daily_bps = 10_000;
            cfg.risk.trail_bps = 9_999;
        }
        let res = cfg.resolution;
        (
            prop::collection::vec(series(), cfg.markets as usize),
            prop::collection::vec(
                (
                    0..TICKS * res,
                    intent(cfg.markets, cfg.risk.start),
                    prop::bool::weighted(0.3),
                ),
                0..16,
            ),
            prop_oneof![
                Just(0u64),
                Just(1),
                Just(res - 1),
                Just(res),
                Just(3 * res + 7)
            ],
            prop_oneof![Just(MAX_EVENTS_PER_TICK), Just(64), Just(u32::MAX)],
        )
            .prop_map(move |(mut series, made, lag, max_events)| {
                let mut intents = Vec::new();
                for (t, intent, regret) in made {
                    // A stop that was reached at once, taken back before it fills.
                    let stop = matches!(
                        intent,
                        Intent::Entry { stop: true, .. } | Intent::Brackets { .. }
                    );
                    intents.push((t, intent));
                    if stop && regret {
                        intents.push((t + res, Intent::CancelNewest));
                    }
                }
                if dying {
                    series[0][20..].fill(None);
                    let notional = (cfg.risk.start / 10).max(1);
                    let (market, side) = (0, Side::Long);
                    intents.push((
                        0,
                        Intent::Open {
                            market,
                            side,
                            notional,
                        },
                    ));
                    intents.extend([33, 45].map(|k| (k * res, Intent::CloseNth(0))));
                    if stopped {
                        // Any price reaches it: the last one there is, if tick 19 has one.
                        let (nth, sl, tp) = (0, Some(40), None);
                        intents.push((18 * res, Intent::Brackets { nth, sl, tp }));
                    }
                }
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

/// What a price does to an order that waits for it (T3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Touch {
    /// Nothing yet.
    No,
    /// It is a market order from the next tick on.
    Triggers,
    /// It fills, at its own price.
    FillsAt(i128),
}

/// What `mark` does to an order that has not been triggered. `side` is that of
/// the position it opens or closes.
fn touch(kind: &OrderKind, side: Side, mark: i128) -> Touch {
    let long = side == Side::Long;
    let up = |at: i128| if long { mark >= at } else { mark <= at };
    let down = |at: i128| if long { mark <= at } else { mark >= at };
    match *kind {
        OrderKind::Limit { price, .. } if down(price) => Touch::FillsAt(price),
        OrderKind::Stop { price, .. } if up(price) => Touch::Triggers,
        OrderKind::Brackets {
            stop_loss: Some(sl),
            ..
        } if down(sl) => Touch::Triggers,
        OrderKind::Brackets {
            take_profit: Some(tp),
            ..
        } if up(tp) => Touch::FillsAt(tp),
        _ => Touch::No,
    }
}

type Positions = HashMap<u32, (u32, Side, i128, i128)>;

/// The margin that entries may use at `tick`, from what there was before it:
/// equity at the prices before the tick, less the margin of every position.
fn free_before(sc: &Scenario, balance: i128, positions: &Positions, tick: u64) -> i128 {
    let mut free = balance;
    for (m, s, n, entry) in positions.values() {
        let (mark, _) = sc.last(*m, tick - sc.res()).expect("it has a mark");
        free += pnl(*s, *n, *entry, mark)
            .unwrap()
            .clamp(-MAX_VALUE, MAX_VALUE);
    }
    let used: i128 = positions
        .values()
        .map(|(m, _, n, _)| required_margin(*n, sc.cfg.leverage[*m as usize]).unwrap())
        .sum();
    free.clamp(-MAX_VALUE, MAX_VALUE) - used
}

/// Rebuild positions and balance from the event history and check the
/// account-level invariants at every fill.
fn check_history(sc: &Scenario, out: &Outcome) -> Result<(), TestCaseError> {
    let cfg = &sc.cfg;
    let kinds = kinds(&out.log);
    let margin_of =
        |m: u32, n: i128| required_margin(n, cfg.leverage[m as usize]).expect("a valid size");
    let mut balance = cfg.risk.start;
    let mut positions = Positions::new();
    // The orders there are, with the tick they act from, and the stops that
    // were reached, with the tick of that.
    let mut live: HashMap<u32, u64> = HashMap::new();
    let mut triggered: HashMap<u32, u64> = HashMap::new();
    // What entries may still use as margin at this tick.
    let mut now = T0;
    let mut free = 0;
    let mut over = false;
    for l in &out.log {
        let e = match l {
            Log::Event(e) => e,
            Log::Intent { result, .. } => {
                if let Ok(Accepted::Order {
                    id, active_from, ..
                }) = result
                {
                    live.insert(*id, *active_from);
                }
                continue;
            }
        };
        if let Event::Filled { tick, .. }
        | Event::Cancelled {
            reason: CancelReason::Margin,
            tick,
            ..
        } = *e
        {
            if tick > now {
                now = tick;
                free = free_before(sc, balance, &positions, tick);
            }
        }
        if let Event::Filled { order, .. } | Event::Cancelled { order, .. } = e {
            live.remove(order);
        }
        match *e {
            Event::Triggered { order, price, tick } => {
                let (market, side, ..) = match kinds[&order] {
                    OrderKind::Brackets { position, .. } => positions[&position],
                    OrderKind::Stop {
                        market,
                        side,
                        notional,
                        price,
                    } => (market, side, notional, price),
                    kind => panic!("{kind:?} was triggered"),
                };
                prop_assert_eq!(sc.usable(market, tick), Some(price));
                prop_assert_eq!(touch(&kinds[&order], side, price), Touch::Triggers);
                prop_assert_eq!(triggered.insert(order, tick), None, "triggered twice");
            }
            // Only for want of margin: a slot was kept since it was placed. A
            // limit before it may have set some aside, which is not told here.
            Event::Cancelled {
                order,
                reason: CancelReason::Margin,
                tick,
            } => {
                let before = live.iter().any(|(id, from)| {
                    *id < order && *from <= tick && matches!(kinds[id], OrderKind::Limit { .. })
                });
                let (market, _, notional) = kinds[&order].opening().expect("an entry");
                let needed = margin_of(market, notional) + fill_fee(notional, cfg.fee_ppm).unwrap();
                prop_assert!(before || needed > free, "order {} would have fit", order);
            }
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
                // Every fill is at the price its kind allows at that tick. An
                // account that ends closes at the last prices there were, and
                // so does a close in a market without any for a day.
                let (mark, marked_at) = sc.last(market, tick).expect("a position has a mark");
                let gone = closing && tick - marked_at >= STALE_SECS;
                let kind = kinds.get(&order);
                // A market order, or one that a price before this one made so.
                let blind = match kind {
                    Some(OrderKind::Open { .. } | OrderKind::Close { .. }) => true,
                    _ => triggered.get(&order).is_some_and(|at| *at < tick),
                };
                let expected = match kind {
                    None => Touch::FillsAt(mark),
                    Some(_) if blind && (marked_at == tick || gone) => Touch::FillsAt(mark),
                    Some(kind) if !blind && marked_at == tick => touch(kind, side, mark),
                    Some(_) => Touch::No,
                };
                prop_assert_eq!(Touch::FillsAt(price), expected, "order {}", order);
                prop_assert_eq!(order == 0, kind.is_none());
                let margin = margin_of(market, notional);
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
                    if blind {
                        free += margin - fee;
                    }
                } else {
                    prop_assert!(!over);
                    prop_assert_eq!(realized, 0);
                    balance = balance.saturating_sub(fee).clamp(-MAX_VALUE, MAX_VALUE);
                    positions.insert(position, (market, side, notional, price));
                    prop_assert!(
                        positions.len() <= cfg.max_positions as usize,
                        "slots exceeded"
                    );
                    // Its margin was there before the tick (T9).
                    free -= margin + fee;
                    prop_assert!(free >= 0, "order {} had no margin", order);
                }
            }
            Event::Halted { .. } | Event::Expired { .. } => over = true,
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
    /// or a fee, fills use the prices their kind allows, slots are respected,
    /// and an entry fills or not by the margin there was before its tick.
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
            None => prop_assert!(acc.status != Status::Halted),
        }
    }

    /// An account expires at the first tick `idle_secs` after its trader's
    /// last accepted intent, and takes no intent from that time on, whether or
    /// not that tick has been processed. Nothing is left open.
    #[test]
    fn expires_after_the_last_accepted_intent(sc in scenario()) {
        let (out, _) = reference(&sc);
        let idle = sc.cfg.idle_secs;
        let mut touched = T0;
        let mut over = None;
        for l in &out.log {
            match l {
                Log::Intent { at, result: Ok(_) } => {
                    prop_assert_eq!(over, None);
                    prop_assert!(idle == 0 || *at < touched + idle, "accepted too late");
                    touched = *at;
                }
                Log::Intent { at, result: Err(EngineError::Expired) } => {
                    prop_assert!(idle > 0 && *at >= touched + idle, "refused too early");
                }
                Log::Event(Event::Halted { tick, .. }) => over = Some((Status::Halted, *tick)),
                Log::Event(Event::Expired { tick, .. }) => over = Some((Status::Expired, *tick)),
                Log::Event(Event::Filled { tick, .. } | Event::Cancelled { tick, .. }) => {
                    prop_assert!(over.is_none_or(|(_, end)| *tick == end));
                }
                _ => {}
            }
        }
        prop_assert_eq!(out.acc.touched_at, touched);
        let due = (idle > 0).then(|| tick_of(touched + idle + sc.res() - 1, sc.res()));
        match over {
            Some((Status::Expired, last)) => {
                prop_assert_eq!(Some(last), due);
                // No order acts at that tick: what is open just ends.
                for e in events(&out.log) {
                    match *e {
                        Event::Filled { order, tick, .. } if tick == last => {
                            prop_assert_eq!(order, 0);
                        }
                        Event::Cancelled { reason, tick, .. } if tick == last => {
                            prop_assert_eq!(reason, CancelReason::Expired);
                        }
                        Event::PriceMissing { tick, .. } => prop_assert!(tick < last),
                        _ => {}
                    }
                }
            }
            Some((_, tick)) => prop_assert!(due.is_none_or(|d| tick <= d)),
            None => prop_assert!(due.is_none_or(|d| d > sc.end())),
        }
        prop_assert_eq!(out.acc.status, over.map_or(Status::Active, |(status, _)| status));
    }

    /// First touch: a limit, stop, stop loss or take profit acts at the first
    /// tick whose price reaches it, while it is there.
    #[test]
    fn acts_at_first_touch(sc in scenario()) {
        let (out, _) = reference(&sc);
        let res = sc.res();
        let kinds = kinds(&out.log);
        let mut from = HashMap::new();
        let mut until = HashMap::new();
        // Market, side, and the first tick at which its brackets count.
        let mut positions = HashMap::new();
        let mut end = sc.end() + res;
        for l in &out.log {
            match *l {
                Log::Intent { result: Ok(Accepted::Order { id, active_from, .. }), .. } => {
                    from.insert(id, active_from);
                }
                Log::Event(Event::Filled { order, position, market, side, tick, closing, .. }) => {
                    until.entry(order).or_insert(tick);
                    if !closing {
                        // Limits come after the brackets.
                        let late = matches!(kinds[&order], OrderKind::Limit { .. });
                        positions.insert(position, (market, side, tick + u64::from(late) * res));
                    }
                }
                Log::Event(Event::Triggered { order, tick, .. } | Event::Cancelled { order, tick, .. }) => {
                    until.entry(order).or_insert(tick);
                }
                Log::Event(Event::Halted { tick, .. } | Event::Expired { tick, .. }) => end = tick,
                _ => {}
            }
        }
        for (id, kind) in &kinds {
            let (market, side, open) = match kind {
                OrderKind::Open { .. } | OrderKind::Close { .. } => continue,
                OrderKind::Brackets { position, .. } => match positions.get(position) {
                    Some(p) => *p,
                    None => continue,
                },
                kind => {
                    let (market, side, _) = kind.opening().expect("an entry");
                    (market, side, 0)
                }
            };
            let mut t = open.max(from[id]);
            while t < until.get(id).copied().unwrap_or(end) {
                let touched = sc.usable(market, t).map(|mark| touch(kind, side, mark));
                prop_assert!(matches!(touched, None | Some(Touch::No)), "{:?} at {}", kind, t);
                t += res;
            }
        }
    }

    /// No order fills at a tick that was already known when it was made, and
    /// a cancel only affects ticks after the time it was made.
    #[test]
    fn intents_only_affect_the_future(sc in scenario()) {
        let (out, _) = reference(&sc);
        let res = sc.res();
        let mut placed_at = HashMap::new();
        let mut ends = HashMap::new();
        // Latest brackets per position: new brackets cancel them from their tick.
        let mut brackets = HashMap::new();
        for l in &out.log {
            match l {
                Log::Intent { at, result: Ok(Accepted::Order { id, kind, active_from }) } => {
                    prop_assert_eq!(*active_from, next_tick(*at, res).unwrap());
                    placed_at.insert(*id, *at);
                    if let OrderKind::Brackets { position, .. } = kind {
                        if let Some(old) = brackets.insert(*position, *id) {
                            ends.entry(old).or_insert(*active_from);
                        }
                    }
                }
                Log::Intent { at, result: Ok(Accepted::Cancel { order, cancel_from }) } => {
                    prop_assert_eq!(*cancel_from, next_tick(*at, res).unwrap());
                    prop_assert_eq!(ends.insert(*order, *cancel_from), None, "cancelled twice");
                }
                Log::Event(Event::Filled { order, tick, .. } | Event::Triggered { order, tick, .. })
                    if *order != 0 =>
                {
                    prop_assert!(*tick > placed_at[order], "acted on a known price");
                    if let Some(from) = ends.get(order) {
                        prop_assert!(*tick < *from, "acted after its cancel took effect");
                    }
                }
                Log::Event(Event::Cancelled { order, reason: CancelReason::User, tick }) => {
                    prop_assert_eq!(Some(tick), ends.get(order));
                }
                _ => {}
            }
        }
    }

    /// A market order fills at the first tick from its active tick on at which
    /// its market has a price (unless margin cancels it). So does a stop that
    /// was reached, from the tick after that.
    #[test]
    fn market_fills_at_first_priced_tick(sc in scenario()) {
        let (out, _) = reference(&sc);
        let res = sc.res();
        let mut active = HashMap::new();
        for l in &out.log {
            match l {
                Log::Intent {
                    result: Ok(Accepted::Order { id, kind: OrderKind::Open { .. } | OrderKind::Close { .. }, active_from }),
                    ..
                } => {
                    active.insert(*id, *active_from);
                }
                Log::Event(Event::Triggered { order, tick, .. }) => {
                    active.insert(*order, tick + res);
                }
                Log::Event(Event::Filled { order, market, tick, .. })
                    if active.contains_key(order)
                        && tick - sc.last(*market, *tick).unwrap().1 < STALE_SECS =>
                {
                    let mut t = active[order];
                    while t < *tick {
                        prop_assert_eq!(sc.usable(*market, t), None, "order {} skipped a tick", order);
                        t += res;
                    }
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
        let mut triggered = HashMap::new();
        for l in &out.log {
            if let Log::Event(Event::Triggered { order, tick, .. }) = l {
                triggered.insert(*order, *tick);
            }
            if let Log::Event(Event::Filled {
                order,
                tick,
                market,
                ..
            }) = l
            {
                let reached = triggered.get(order);
                if sc.usable(*market, *tick).is_none() {
                    match (kinds.get(order), reached) {
                        (Some(_), Some(_)) => hit("stop loss in a dead market"),
                        (Some(_), _) => hit("close in a dead market"),
                        _ => hit("ended at an older price"),
                    }
                }
                if reached.is_some_and(|t| *tick > t + sc.res()) {
                    hit("stop that waited for a price");
                }
                match (kinds.get(order), reached) {
                    (Some(OrderKind::Limit { .. }), _) => hit("limit entry"),
                    (Some(OrderKind::Stop { .. }), _) => hit("stop entry"),
                    (Some(OrderKind::Brackets { .. }), None) => hit("take profit"),
                    (Some(OrderKind::Brackets { .. }), _) => hit("stop loss"),
                    _ => {}
                }
            }
            if let Log::Event(Event::Cancelled { order, reason, .. }) = l {
                match reason {
                    CancelReason::User if triggered.contains_key(order) => {
                        hit("reached stop taken back")
                    }
                    CancelReason::NoPrice if triggered.contains_key(order) => {
                        hit("reached stop without a price")
                    }
                    CancelReason::Halt if triggered.contains_key(order) => {
                        hit("halt before a reached stop")
                    }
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
                Log::Intent {
                    result: Err(EngineError::Expired),
                    ..
                } => hit("intent made too late"),
                Log::Event(Event::Expired { .. }) => hit("expired"),
                Log::Event(Event::Cancelled {
                    reason: CancelReason::Expired,
                    ..
                }) => hit("expired with orders"),
                Log::Event(Event::Filled { order: 0, .. }) if out.acc.status == Status::Expired => {
                    hit("expired with positions")
                }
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
        "reached stop taken back",
        "reached stop without a price",
        "halt before a reached stop",
        "stop that waited for a price",
        "stop loss in a dead market",
        "close in a dead market",
        "ended at an older price",
        "expired",
        "expired with orders",
        "expired with positions",
        "intent made too late",
    ] {
        assert!(
            seen.get(k).copied().unwrap_or(0) >= 5,
            "{k} reached only {:?} times: {seen:?}",
            seen.get(k)
        );
    }
}
