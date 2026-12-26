//! Rule T9: no order is picked by the price it gets.
//!
//! A tick's price can be the average of the trades since the tick, as the
//! Reflector adapter's are. When that average is above the last trade before
//! the tick, the market at the end of it is on average half as far again above
//! that trade. So whoever gets an order filled at the average only when it is
//! high enough has bought below the market, with no knowledge of the future:
//! 9 to 14 hundredths of a per cent a trade, against 9 of fees for both ways,
//! and enough to be paid by most challenges.
//!
//! The first test looks at every order of random accounts: played twice with
//! other prices, a tick gives its price to the same orders. The second lets
//! bots try the ways we know of on a market that nobody can foresee.

use std::collections::BTreeMap;

use ordeal_core::engine::{
    Account, CancelReason, Config, Event, IntentKind, Order, OrderKind, Status, MAX_MARKETS,
    MAX_PRICE,
};
use ordeal_core::margin::required_margin;
use ordeal_core::pnl::{fill_fee, pnl, Side};
use ordeal_core::risk::RiskParams;

const RES: u64 = 300;
/// A multiple of `RES`.
const T0: u64 = 1_765_000_200;
const START: i128 = 100_000_000_000;
const SIDES: [Side; 2] = [Side::Long, Side::Short];

const fn tick(k: u64) -> u64 {
    T0 + k * RES
}

/// SplitMix64: the same numbers on every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn pick<T: Copy>(&mut self, of: &[T]) -> T {
        of[self.below(of.len() as u64) as usize]
    }

    fn unit(&mut self) -> f64 {
        ((self.next() >> 11) as f64 + 0.5) / (1u64 << 53) as f64
    }

    fn normal(&mut self) -> f64 {
        (-2.0 * self.unit().ln()).sqrt() * (std::f64::consts::TAU * self.unit()).cos()
    }
}

fn config(leverage: u32, max_positions: u32, markets: u32) -> Config {
    Config {
        // So wide that hardly any account ends early.
        risk: RiskParams {
            start: START,
            daily_bps: 9_000,
            trail_bps: 9_000,
        },
        fee_ppm: 450,
        max_positions,
        max_fill_delay_ticks: 3,
        resolution: RES,
        markets,
        leverage: [leverage; MAX_MARKETS],
        idle_secs: 0,
    }
}

// ---- The same tick at other prices ----

/// What became of an order at a tick, as far as its price may tell.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    AtTick,
    AtOwn,
    Unfit,
    Other,
}

fn price(r: &mut Rng) -> i128 {
    98_000 + r.below(4_001) as i128
}

/// Any intent, often about what the account already has.
fn intent(r: &mut Rng, cfg: &Config, acc: &Account) -> IntentKind {
    let market = r.below(u64::from(cfg.markets)) as u32;
    let side = r.pick(&SIDES);
    let percent = i128::from(cfg.leverage[0]) * (1 + r.below(99) as i128);
    let notional = START / 100 * percent;
    let at = price(r);
    let orders: Vec<u32> = acc.orders_by_id().map(|o| o.id).collect();
    let held: Vec<u32> = acc.positions_by_id().map(|p| p.id).collect();
    // Positions and the entries that may become one.
    let owners: Vec<(u32, Side)> = acc
        .positions_by_id()
        .map(|p| (p.id, p.side))
        .chain(
            acc.orders_by_id()
                .filter_map(|o| Some((o.id, o.kind.opening()?.1))),
        )
        .collect();
    let kind = match r.below(12) {
        0 if !orders.is_empty() => return IntentKind::Cancel(r.pick(&orders)),
        1 if !held.is_empty() => OrderKind::Close {
            position: r.pick(&held),
        },
        2..=5 if !owners.is_empty() => {
            let (position, side) = r.pick(&owners);
            let other = price(r);
            let (low, high) = (at.min(other), at.max(other) + 1);
            let (sl, tp) = match side {
                Side::Long => (low, high),
                Side::Short => (high, low),
            };
            let which = r.below(4);
            OrderKind::Brackets {
                position,
                stop_loss: (which != 0).then_some(sl),
                take_profit: (which != 1).then_some(tp),
            }
        }
        6 | 7 => OrderKind::Open {
            market,
            side,
            notional,
        },
        8 | 9 => OrderKind::Stop {
            market,
            side,
            notional,
            price: at,
        },
        _ => OrderKind::Limit {
            market,
            side,
            notional,
            price: at,
        },
    };
    IntentKind::Place(kind)
}

/// Play tick `k` at `prices` and tell what became of each of its orders.
fn play(
    acc: &Account,
    cfg: &Config,
    k: u64,
    prices: &[Option<i128>],
) -> (Account, BTreeMap<u32, End>) {
    let mut acc = *acc;
    let before = acc;
    let mut ends = BTreeMap::new();
    acc.advance(
        cfg,
        tick(k),
        1,
        u32::MAX,
        |m, _| prices[m as usize],
        |e| match e {
            Event::Filled { order, price, .. } if order != 0 => {
                let o = before.order(order).expect("it was there before the tick");
                let own = match o.kind {
                    OrderKind::Limit { .. } => true,
                    OrderKind::Brackets { take_profit, .. } => {
                        !o.triggered && take_profit == Some(price)
                    }
                    _ => false,
                };
                ends.insert(order, if own { End::AtOwn } else { End::AtTick });
            }
            Event::Cancelled { order, reason, .. } => {
                let end = match reason {
                    CancelReason::Margin => End::Unfit,
                    _ => End::Other,
                };
                ends.insert(order, end);
            }
            _ => {}
        },
    )
    .unwrap();
    (acc, ends)
}

/// Filled, or refused for margin, whatever the price is.
fn is_blind(o: &Order) -> bool {
    o.triggered || matches!(o.kind, OrderKind::Open { .. } | OrderKind::Close { .. })
}

#[test]
fn a_tick_gives_its_price_to_the_same_orders_whatever_it_is() {
    let (mut blind, mut unfit, mut limits, mut triggered) = (0, 0, 0, 0);
    for seed in 0..60_000 {
        let r = &mut Rng(seed);
        let cfg = config(1 + r.below(5) as u32, 1 + r.below(5) as u32, 2);
        let mut acc = Account::open(&cfg, T0).unwrap();
        let ticks = 1 + r.below(6);
        for k in 1..=ticks {
            let now = tick(k) - 1;
            for _ in 0..r.below(6) {
                let kind = intent(r, &cfg, &acc);
                let _ = acc.submit(&cfg, kind, now, now);
            }
            if k < ticks {
                let p = [price(r), price(r)].map(Some);
                acc = play(&acc, &cfg, k, &p).0;
            }
        }
        if acc.status != Status::Active {
            continue;
        }
        // The last tick twice, with a gap in the same place if at all.
        let gap = r.below(20) as usize;
        let mut world = || {
            let mut p = [price(r), price(r)].map(Some);
            if let Some(p) = p.get_mut(gap) {
                *p = None;
            }
            (p, play(&acc, &cfg, ticks, &p).1)
        };
        let ((p, a), (q, b)) = (world(), world());
        for o in acc.orders_by_id() {
            let ends = (a.get(&o.id).copied(), b.get(&o.id).copied());
            // At its end an account drops what is left, which tells nothing.
            let ends = match ends {
                (Some(End::Other), None) | (None, Some(End::Other)) => (None, None),
                ends => ends,
            };
            if is_blind(o) {
                assert_eq!(ends.0, ends.1, "account {seed}, {o:?}, at {p:?} and {q:?}");
                blind += u32::from(ends.0 == Some(End::AtTick));
                triggered += u32::from(o.triggered && ends.0 == Some(End::AtTick));
                unfit += u32::from(ends.0 == Some(End::Unfit));
            } else {
                // It never gets the tick's price; a limit fits at all of the
                // prices that reach it or at none.
                assert!(
                    ![ends.0, ends.1].contains(&Some(End::AtTick)),
                    "{seed} {o:?}"
                );
                let wrong = [
                    (Some(End::AtOwn), Some(End::Unfit)),
                    (Some(End::Unfit), Some(End::AtOwn)),
                ];
                assert!(
                    !wrong.contains(&ends),
                    "account {seed}, {o:?}, {p:?}, {q:?}"
                );
                limits += u32::from(ends == (Some(End::AtOwn), Some(End::AtOwn)));
            }
        }
    }
    let seen = [blind, unfit, limits, triggered];
    assert!(seen.iter().all(|n| *n > 1_000), "{seen:?}");
}

// ---- Bots ----

/// What a price moves in one tick: 0.28 %, as at 90 % a year.
const STEP: f64 = 0.0028;
const UNIT: f64 = 1e14;

/// A market that goes up as far and as often as down: nobody can foresee it.
struct Market {
    rng: Rng,
    /// Price of tick `k`: the average of the trades from it to the next one.
    avg: Vec<i128>,
    /// The last trade before the next tick. All that a bot knows.
    last: f64,
}

impl Market {
    /// The trades of the next tick. For a random walk the way to the end, `y`,
    /// and the average on the way to it go together like this.
    fn trade(&mut self) {
        let (y, z) = (self.rng.normal(), self.rng.normal());
        let average = y / 2.0 + z / 12f64.sqrt();
        self.avg
            .push((self.last * (1.0 + STEP * average) * UNIT) as i128);
        self.last *= 1.0 + STEP * y;
    }

    /// The last trade, moved by `way`.
    fn near(&self, way: f64) -> i128 {
        (self.last * (1.0 + way) * UNIT) as i128
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Bot {
    /// For control: a market order.
    Plain,
    /// A stop entry that only a favourable average reaches.
    Stop,
    /// A market order, and a stop loss that takes it out again unless the
    /// average was favourable.
    StopLoss,
    /// A market order so large that its margin is there only at a favourable
    /// average, which a small position makes it depend on.
    Margin,
    /// A limit above the market is good only if the average comes close to
    /// it. This one is so large that it fits only then.
    Limit,
    /// The same, with a tiny limit before it that is reached at all the other
    /// averages, and takes the margin it needs.
    Sensor,
    /// The same, with a position that takes up the margin until its take
    /// profit, which only a favourable average reaches.
    TakeProfit,
}

/// How far from the last trade an average has to be to be worth more than two
/// fees; how far away the limits are, and where the averages good for them begin.
const FAR: f64 = 0.0018;
const LIMIT: f64 = 0.0040;
const CLOSE: f64 = 0.0035;

/// The largest size for which `fits`.
fn most(fits: impl Fn(i128) -> bool) -> i128 {
    let (mut low, mut high) = (0, 100 * START);
    while low < high {
        let n = (low + high + 1) / 2;
        if fits(n) {
            low = n;
        } else {
            high = n - 1;
        }
    }
    low
}

/// One try of a bot: what it made of the size it bought, before fees, if its
/// order filled.
fn attempt(bot: Bot, m: &mut Market) -> Option<f64> {
    const LEVERAGE: i128 = 2;
    let cfg = config(LEVERAGE as u32, 5, 1);
    let needs = |n: i128| required_margin(n, 2).unwrap() + fill_fee(n, cfg.fee_ppm).unwrap();
    let mut acc = Account::open(&cfg, T0).unwrap();
    m.avg = vec![m.near(0.0)];
    let long = Side::Long;
    let open = |side, notional| OrderKind::Open {
        market: 0,
        side,
        notional,
    };
    let limit = |notional, price| OrderKind::Limit {
        market: 0,
        side: long,
        notional,
        price,
    };
    let exits = |position, stop_loss, take_profit| OrderKind::Brackets {
        position,
        stop_loss,
        take_profit,
    };
    // Any price reaches it.
    let out = |position| exits(position, Some(MAX_PRICE), None);

    // What has to be there before.
    let before: &[OrderKind] = match bot {
        Bot::Margin => &[
            open(long, START * 11 / 20),
            open(Side::Short, START * 10 / 20),
        ],
        Bot::TakeProfit => &[open(long, START * 19 / 10)],
        _ => &[],
    };
    for kind in before {
        acc.place(&cfg, *kind, T0).unwrap();
    }
    m.trade();
    let mut big = 0;
    let mut made = None;
    let mut run = |acc: &mut Account, m: &Market, big: u32, k: u64| {
        acc.advance(
            &cfg,
            tick(k),
            u32::MAX,
            u32::MAX,
            |_, t| Some(m.avg[((t - T0) / RES) as usize]),
            |e| {
                if let Event::Filled {
                    position,
                    realized,
                    notional,
                    closing: true,
                    ..
                } = e
                {
                    if position == big {
                        made = Some(realized as f64 / notional as f64);
                    }
                }
            },
        )
        .unwrap();
    };
    run(&mut acc, m, big, 1);

    // All trades up to tick 2 are known now, and none after it.
    let now = tick(2) - 1;
    let place = |acc: &mut Account, kind| acc.place(&cfg, kind, now).unwrap().0;
    let held: Vec<_> = acc.positions_by_id().copied().collect();
    let worth = |price: i128| {
        held.iter().fold(acc.balance, |sum, p| {
            sum + pnl(p.side, p.notional, p.entry, price).unwrap() - needs(p.notional)
                + fill_fee(p.notional, cfg.fee_ppm).unwrap()
        })
    };
    let level = m.near(LIMIT);
    match bot {
        Bot::Plain | Bot::StopLoss => big = place(&mut acc, open(long, START)),
        Bot::Stop => {
            let kind = OrderKind::Stop {
                market: 0,
                side: long,
                notional: START,
                price: m.near(FAR),
            };
            big = place(&mut acc, kind);
        }
        Bot::Margin => {
            let there = worth(m.near(FAR));
            big = place(&mut acc, open(long, most(|n| needs(n) <= there)));
        }
        Bot::Limit => {
            let size = most(|n| needs(n) <= START + pnl(long, n, level, m.near(CLOSE)).unwrap());
            big = place(&mut acc, limit(size, level));
        }
        Bot::Sensor => {
            let tiny = place(&mut acc, limit(10, m.near(CLOSE)));
            place(&mut acc, out(tiny));
            big = place(&mut acc, limit(most(|n| needs(n) <= START), level));
        }
        Bot::TakeProfit => {
            place(&mut acc, exits(1, None, Some(m.near(CLOSE))));
            big = place(&mut acc, limit(START, level));
        }
    }
    let exit = match bot {
        Bot::StopLoss => exits(big, Some(m.near(FAR)), None),
        _ => out(big),
    };
    place(&mut acc, exit);
    m.trade();
    run(&mut acc, m, big, 2);

    // The trades up to tick 3 are known. What was not reached goes, and what
    // was filled goes at the next price there is.
    let now = tick(3) - 1;
    for o in acc.orders_by_id().copied().collect::<Vec<_>>() {
        if o.kind.opening().is_some() && !o.triggered {
            acc.cancel(&cfg, o.id, now).unwrap();
        }
    }
    if bot == Bot::StopLoss && acc.order(big + 1).is_some_and(|o| !o.triggered) {
        acc.place(&cfg, out(big), now).unwrap();
    }
    for _ in 3..=6 {
        m.trade();
    }
    run(&mut acc, m, big, 6);
    assert!(acc.position(big).is_none(), "{bot:?} is still in");
    made
}

/// Mean and its standard error, in hundredths of a per cent.
fn mean(of: &[f64]) -> (f64, f64) {
    let n = of.len() as f64;
    let mean = of.iter().sum::<f64>() / n;
    let var = of.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n;
    (mean * 1e4, (var / n).sqrt() * 1e4)
}

#[test]
fn no_order_earns_on_a_market_that_nobody_can_foresee() {
    let mut m = Market {
        rng: Rng(7),
        avg: vec![],
        last: 0.4,
    };
    // What these tests have to notice: the stop, filled at the average that
    // reached it and closed at the next one.
    let mut old = vec![];
    for _ in 0..60_000 {
        m.avg.clear();
        m.last = 0.4;
        let level = m.near(FAR);
        m.trade();
        m.trade();
        if m.avg[0] >= level {
            old.push(m.avg[1] as f64 / m.avg[0] as f64 - 1.0);
        }
    }
    let (earned, err) = mean(&old);
    assert!(earned > 9.0 && earned > 10.0 * err, "{earned} +- {err}");

    for bot in [
        Bot::Plain,
        Bot::Stop,
        Bot::StopLoss,
        Bot::Margin,
        Bot::Limit,
        Bot::Sensor,
        Bot::TakeProfit,
    ] {
        let mut made = vec![];
        for _ in 0..60_000 {
            m.last = 0.4;
            made.extend(attempt(bot, &mut m));
        }
        let fills = made.len();
        if fills == 0 {
            // The order that would have earned can no longer be made to fit.
            assert!(matches!(bot, Bot::Sensor | Bot::TakeProfit), "{bot:?}");
            continue;
        }
        let (earned, err) = mean(&made);
        println!("{bot:?}: {fills} fills, {earned:.2} +- {err:.2}");
        assert!(fills > 5_000, "{bot:?} filled only {fills} times");
        assert!(earned < 4.0 * err, "{bot:?} earns {earned:.2} +- {err:.2}");
        if bot == Bot::Plain {
            assert!(earned > -4.0 * err, "{earned:.2} +- {err:.2}");
        }
    }
}
