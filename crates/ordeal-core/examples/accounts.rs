//! Random accounts with everything that is public about them, one JSON object a
//! line: their terms, the prices of their markets, the events the venue writes
//! for them and the state it stores. The SDK checks an account by the same
//! rules, written a second time; its tests run that check on these.
//!
//! ```sh
//! cargo run -q -p ordeal-core --example accounts -- 80 > packages/sdk/test/accounts.jsonl
//! ```
//!
//! The same numbers every time: there is no other source of chance than `Dice`.

use ordeal_core::engine::{
    Account, CancelReason, Config, Event, IntentKind, OrderKind, Status, Submitted,
    MAX_EVENTS_PER_TICK, MAX_PRICE, NEVER,
};
use ordeal_core::pnl::Side;
use ordeal_core::risk::{Breach, RiskParams};

const DAY: u64 = 86_400;
/// A midnight.
const T0: u64 = 19_675 * DAY;
const START: i128 = 10_000_000_000;

struct Dice(u64);

impl Dice {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % n
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }

    fn pick<T: Copy>(&mut self, of: &[T]) -> T {
        of[self.below(of.len() as u64) as usize]
    }

    fn side(&mut self) -> Side {
        self.pick(&[Side::Long, Side::Short])
    }
}

fn config(d: &mut Dice) -> Config {
    let resolution = d.pick(&[10, 300, 3_600, 43_200]);
    Config {
        risk: RiskParams {
            start: START,
            daily_bps: d.pick(&[50, 300, 500, 10_000]),
            trail_bps: d.pick(&[200, 1_000, 9_999]),
        },
        fee_ppm: d.pick(&[0, 450, 5_000]),
        max_positions: 1 + d.below(5) as u32,
        max_fill_delay_ticks: d.below(4) as u32,
        resolution,
        markets: 1 + d.below(3) as u32,
        leverage: [10, 5, 2, 1],
        idle_secs: match d.below(3) {
            0 => 0,
            _ => (3 + d.below(12)) * resolution + d.below(resolution),
        },
    }
}

/// Prices that walk by up to `step` hundredths of a per cent a tick, with gaps
/// and prices that nobody can use; some markets stop for good.
fn series(d: &mut Dice, ticks: u64) -> Vec<Option<i128>> {
    let step = d.pick(&[0, 30, 300]) as i128;
    let dies = if d.one_in(3) { d.below(ticks) } else { ticks };
    let mut px = 1_000_000_000_000i128;
    (0..ticks)
        .map(|k| {
            px += px * (i128::from(d.below(2_001)) - 1_000) * step / 10_000_000;
            let shown = match d.below(60) {
                0 => 0,
                1 => 2 * MAX_PRICE,
                _ => px,
            };
            (k < dies && !d.one_in(10)).then_some(shown)
        })
        .collect()
}

fn order(d: &mut Dice, cfg: &Config, acc: &Account, near: impl Fn(u32) -> i128) -> IntentKind {
    let market = d.below(u64::from(cfg.markets)) as u32;
    let side = d.side();
    let notional = START / 100 * (1 + d.below(400) as i128);
    let around = |d: &mut Dice, m: u32| near(m) * (980 + d.below(41) as i128) / 1_000;
    let price = around(d, market);
    let held: Vec<_> = acc.positions_by_id().map(|p| p.id).collect();
    let pending: Vec<_> = acc.orders_by_id().map(|o| o.id).collect();
    // Brackets go on a position or on an entry that still waits; some have one
    // side, and a few have them crossed.
    let to_protect: Vec<_> = acc
        .positions_by_id()
        .map(|p| (p.id, p.market, p.side))
        .chain(acc.orders_by_id().filter_map(|o| {
            let (market, side, _) = o.kind.opening()?;
            Some((o.id, market, side))
        }))
        .collect();
    match d.below(10) {
        0 | 1 if !held.is_empty() => IntentKind::Place(OrderKind::Close {
            position: d.pick(&held),
        }),
        2 | 3 if !to_protect.is_empty() => {
            let (position, m, side) = d.pick(&to_protect);
            let (a, b) = (around(d, m), around(d, m));
            let (low, high) = (a.min(b), a.max(b) + 1);
            let crossed = d.one_in(12);
            let (sl, tp) = match (side == Side::Long) != crossed {
                true => (low, high),
                false => (high, low),
            };
            let only = d.below(6);
            IntentKind::Place(OrderKind::Brackets {
                position,
                stop_loss: (only != 0).then_some(sl),
                take_profit: (only != 1).then_some(tp),
            })
        }
        4 if !pending.is_empty() => IntentKind::Cancel(d.pick(&pending)),
        5 => IntentKind::Place(OrderKind::Limit {
            market,
            side,
            notional,
            price,
        }),
        6 => IntentKind::Place(OrderKind::Stop {
            market,
            side,
            notional,
            price,
        }),
        _ => IntentKind::Place(OrderKind::Open {
            market,
            side,
            notional,
        }),
    }
}

fn side(s: Side) -> u32 {
    s as u32
}

fn opt(v: Option<i128>) -> String {
    v.map_or("null".into(), |v| v.to_string())
}

fn list(items: impl Iterator<Item = String>) -> String {
    format!("[{}]", items.collect::<Vec<_>>().join(","))
}

fn request(kind: &OrderKind) -> String {
    match *kind {
        OrderKind::Open {
            market,
            side: s,
            notional,
        } => format!(r#"["Open",{market},{},{notional}]"#, side(s)),
        OrderKind::Limit {
            market,
            side: s,
            notional,
            price,
        } => format!(r#"["Limit",{market},{},{notional},{price}]"#, side(s)),
        OrderKind::Stop {
            market,
            side: s,
            notional,
            price,
        } => format!(r#"["Stop",{market},{},{notional},{price}]"#, side(s)),
        OrderKind::Close { position } => format!(r#"["Close",{position}]"#),
        OrderKind::Brackets {
            position,
            stop_loss,
            take_profit,
        } => format!(
            r#"["Brackets",{position},{},{}]"#,
            opt(stop_loss),
            opt(take_profit)
        ),
    }
}

fn placed(order: u32, kind: &OrderKind, active_from: u64, now: u64) -> String {
    let req = request(kind);
    format!(r#"["placed",{order},{req},{active_from},{now}]"#)
}

fn cancel(order: u32, cancel_from: u64, now: u64) -> String {
    format!(r#"["cancel",{order},{cancel_from},{now}]"#)
}

fn intent(kind: &IntentKind) -> String {
    match kind {
        IntentKind::Place(k) => request(k),
        IntentKind::Cancel(id) => format!(r#"["Cancel",{id}]"#),
    }
}

/// The venue's event for one of the engine's, in the ledger of `now`.
fn event(e: &Event, now: u64) -> String {
    match *e {
        Event::Placed {
            order,
            kind,
            active_from,
            ..
        } => placed(order, &kind, active_from, now),
        Event::Filled {
            order,
            position,
            market,
            side: s,
            notional,
            price,
            tick,
            fee,
            realized,
            closing,
        } => format!(
            r#"["filled",{order},{position},{market},{},{notional},{price},{tick},{fee},{realized},{closing},{now}]"#,
            side(s)
        ),
        Event::Triggered { order, price, tick } => {
            format!(r#"["triggered",{order},{price},{tick},{now}]"#)
        }
        Event::Cancelled {
            order,
            reason,
            tick,
        } => {
            let reason = match reason {
                CancelReason::User => 0,
                CancelReason::NoPrice => 1,
                CancelReason::Margin => 2,
                CancelReason::Halt => 3,
                CancelReason::PositionGone => 4,
                CancelReason::Expired => 5,
            };
            format!(r#"["cancelled",{order},{reason},{tick},{now}]"#)
        }
        Event::Halted {
            tick,
            equity,
            breach,
        } => {
            let breach = match breach {
                Breach::Trailing => 0,
                Breach::Daily => 1,
            };
            format!(r#"["halted",{tick},{equity},{breach},{now}]"#)
        }
        Event::Expired { tick, equity } => format!(r#"["expired",{tick},{equity},{now}]"#),
        // The venue's error has the same name.
        Event::Rejected { at, error } => format!(r#"["rejected",{at},"{error:?}",{now}]"#),
        Event::CancelAccepted {
            order, cancel_from, ..
        } => cancel(order, cancel_from, now),
        Event::PriceMissing { market, tick } => format!(r#"["gap",{market},{tick},{now}]"#),
    }
}

fn account(d: &mut Dice) -> String {
    let cfg = config(d);
    let res = cfg.resolution;
    let ticks = 30 + d.below(40);
    let opened_at = T0 + d.below(DAY);
    let first = opened_at - opened_at % res;
    let prices: Vec<_> = (0..cfg.markets).map(|_| series(d, ticks + 1)).collect();
    let price = |m: u32, t: u64| prices[m as usize][((t - first) / res) as usize];

    let mut acc = Account::open(&cfg, opened_at).unwrap();
    let mut events = Vec::new();
    let mut now = opened_at;
    let end = first + ticks * res;
    // How long after a tick its price is final.
    let lag = d.pick(&[0, res + res / 5]);
    // Some fall behind, and are read while there is still something to do for them.
    let behind = d.one_in(4);
    loop {
        // Now and then several requests in one ledger.
        let later = if d.one_in(4) { 0 } else { d.below(6 * res) };
        now = (now + later).min(end);
        // Whoever advances it goes as far as they like; the last one to the end.
        let reach = match now == end {
            _ if behind && now - first > ticks * res / 2 => d.pick(&[0, 1]),
            true => u32::MAX,
            false => d.pick(&[0, 3, u32::MAX]),
        };
        let until = now.saturating_sub(lag);
        while acc
            .advance(&cfg, until, reach, 4 * MAX_EVENTS_PER_TICK, price, |e| {
                events.push(event(&e, now))
            })
            .unwrap()
            .more
            && reach == u32::MAX
        {}
        if now == end {
            break;
        }
        let near = |m: u32| {
            acc.positions_by_id()
                .find(|p| p.market == m)
                .map(|p| p.mark)
        };
        let last = |m: u32| {
            (first..=now)
                .step_by(res as usize)
                .filter_map(|t| price(m, t))
                .last()
        };
        let kind = order(d, &cfg, &acc, |m| {
            near(m).or_else(|| last(m)).unwrap_or(1_000_000_000_000)
        });
        // What is refused at once leaves no trace on chain.
        match acc.submit(&cfg, kind, now, until) {
            Ok(Submitted::Placed { order, active_from }) => {
                if let IntentKind::Place(k) = kind {
                    events.push(placed(order, &k, active_from, now));
                }
            }
            Ok(Submitted::Queued { active_from }) => {
                let what = intent(&kind);
                events.push(format!(r#"["queued",{now},{active_from},{what}]"#));
            }
            Ok(Submitted::Cancelled {
                cancel_from,
                removed,
            }) => {
                if let IntentKind::Cancel(id) = kind {
                    events.push(cancel(id, cancel_from, now));
                }
                events.extend(removed.map(|e| event(&e, now)));
            }
            Err(_) => {}
        }
    }

    let status = match acc.status {
        Status::Active => 0,
        Status::Halted => 1,
        Status::Expired => 2,
    };
    let series = list(prices.iter().map(|s| list(s.iter().map(|p| opt(*p)))));
    let positions = list(acc.positions_by_id().map(|p| {
        let (id, market, s) = (p.id, p.market, side(p.side));
        let (notional, entry, mark) = (p.notional, p.entry, p.mark);
        format!(
            "[{id},{market},{s},{notional},{entry},{mark},{}]",
            p.marked_at
        )
    }));
    let orders = list(acc.orders_by_id().map(|o| {
        let (id, req) = (o.id, request(&o.kind));
        let until = opt((o.cancel_from != NEVER).then_some(o.cancel_from.into()));
        format!("[{id},{req},{},{},{until}]", o.active_from, o.triggered)
    }));
    let waiting = acc.intents.iter().flatten();
    let intents = list(waiting.map(|i| {
        let what = intent(&i.kind);
        format!("[{},{what},{}]", i.at, i.valid_at)
    }));
    format!(
        concat!(
            r#"{{"limits":{{"start":{},"daily_bps":{},"trail_bps":{},"fee_ppm":{},"max_positions":{},"max_fill_delay_ticks":{},"idle_secs":{}}},"#,
            r#""leverage":{:?},"resolution":{},"lag":{},"opened_at":{},"first":{},"prices":{},"events":[{}],"#,
            r#""state":{{"status":{},"balance":{},"hwm":{},"floor":{},"sod":{},"cursor":{},"touched_at":{},"#,
            r#""next_id":{},"positions":{},"orders":{},"intents":{}}}}}"#
        ),
        cfg.risk.start,
        cfg.risk.daily_bps,
        cfg.risk.trail_bps,
        cfg.fee_ppm,
        cfg.max_positions,
        cfg.max_fill_delay_ticks,
        cfg.idle_secs,
        cfg.leverage,
        res,
        lag,
        opened_at,
        first,
        series,
        events.join(","),
        status,
        acc.balance,
        acc.risk.hwm,
        acc.risk.floor,
        acc.risk.sod,
        acc.cursor,
        acc.touched_at,
        acc.next_id,
        positions,
        orders,
        intents,
    )
}

fn main() {
    let n: u64 = std::env::args()
        .nth(1)
        .map_or(40, |n| n.parse().expect("how many accounts"));
    for i in 1..=n {
        println!(
            "{}",
            account(&mut Dice(i.wrapping_mul(0x9E37_79B9_7F4A_7C15)))
        );
    }
}
