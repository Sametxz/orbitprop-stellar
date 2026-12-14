//! Per-account, per-tick state machine.
//!
//! An account's state is a pure function of the trader's intents (with the
//! ledger time at which they were made) and the oracle price series. Callers
//! only choose *when* ticks are processed, never the outcome:
//!
//! - **Future tick (T1).** An intent made at time `now` takes effect from the
//!   next tick strictly after `now` ([`next_tick`]). Nobody trades at a known price.
//! - **Cursor.** `advance` walks the account's `cursor` over every tick in
//!   order; no tick is skipped while the account holds positions or live orders.
//! - **Tick order (T2).** day roll -> orders in id order -> mark to market and
//!   risk test; a breach halts the account and closes everything at that tick.
//! - **Fill price (T3).** Market orders fill at the tick price.
//! - **Missing data (T5).** If a needed price is missing the order waits; after
//!   `max_fill_delay_ticks` more ticks it is cancelled with `NoPrice`.
//! - **Bounded work (T6).** `advance` stops after `max_ticks` processed ticks or
//!   when the event budget is nearly spent, and reports `more`. Idle stretches
//!   (no positions, no active orders) are skipped for free.
//!
//! This version handles market orders (open and close). Limit, stop and
//! brackets come later.

use crate::margin::required_margin;
use crate::pnl::{fill_fee, pnl, Side};
use crate::risk::{self, Breach, RiskParams, RiskState};
use crate::MathError;

/// Most markets one account can trade.
pub const MAX_MARKETS: usize = 4;
/// Most open positions per account.
pub const MAX_POSITIONS: usize = 5;
/// Most live orders per account.
pub const MAX_ORDERS: usize = 8;
/// `cancel_from` of an order nobody has cancelled.
pub const NEVER: u64 = u64::MAX;
/// Upper bound on the events one processed tick can emit: a price-missing
/// and a cancel per order, a close per position and the halt itself.
pub const MAX_EVENTS_PER_TICK: u32 = (2 * MAX_ORDERS + MAX_POSITIONS + 1) as u32;

/// Errors from engine operations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineError {
    Math(MathError),
    InvalidConfig,
    NotActive,
    UnknownMarket,
    InvalidAmount,
    TooManyOrders,
    SlotsFull,
    PositionNotFound,
    ClosePending,
    OrderNotFound,
    CancelPending,
}

impl From<MathError> for EngineError {
    fn from(e: MathError) -> Self {
        EngineError::Math(e)
    }
}

/// Fixed account parameters, given as data by whoever opens the account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    pub risk: RiskParams,
    /// Fee per fill in parts per million of notional.
    pub fee_ppm: u32,
    /// `1..=MAX_POSITIONS`; pending opens count against it.
    pub max_positions: u32,
    /// Ticks a market order may wait for a price before it is cancelled.
    pub max_fill_delay_ticks: u32,
    /// Seconds per tick (the oracle resolution).
    pub resolution: u64,
    /// Number of markets, `1..=MAX_MARKETS`.
    pub markets: u32,
    /// Leverage per market; entries past `markets` are ignored.
    pub leverage: [u32; MAX_MARKETS],
}

impl Config {
    pub fn validate(&self) -> Result<(), EngineError> {
        self.risk
            .validate()
            .map_err(|_| EngineError::InvalidConfig)?;
        let markets = self.markets as usize;
        let ok = self.fee_ppm < 1_000_000
            && (1..=MAX_POSITIONS as u32).contains(&self.max_positions)
            && self.max_fill_delay_ticks <= 100
            && self.resolution > 0
            && (1..=MAX_MARKETS).contains(&markets)
            && self.leverage[..markets]
                .iter()
                .all(|l| (1..=crate::margin::MAX_LEVERAGE).contains(l));
        if ok {
            Ok(())
        } else {
            Err(EngineError::InvalidConfig)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    Halted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderKind {
    /// Open a new position at market.
    Open {
        market: u32,
        side: Side,
        notional: i128,
    },
    /// Close an open position at market.
    Close { position: u32 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub id: u32,
    pub kind: OrderKind,
    /// First tick at which the order can fill.
    pub active_from: u64,
    /// First tick at which the order is cancelled; [`NEVER`] if not cancelled.
    pub cancel_from: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    /// Equal to the id of the order that opened it.
    pub id: u32,
    pub market: u32,
    pub side: Side,
    pub notional: i128,
    pub entry: i128,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Account {
    pub status: Status,
    pub balance: i128,
    pub risk: RiskState,
    /// Last processed tick.
    pub cursor: u64,
    pub next_id: u32,
    pub positions: [Option<Position>; MAX_POSITIONS],
    pub orders: [Option<Order>; MAX_ORDERS],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelReason {
    User,
    NoPrice,
    Margin,
    Halt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// An order filled, or (with `order == 0`) a position was closed by a halt.
    Filled {
        order: u32,
        position: u32,
        market: u32,
        side: Side,
        notional: i128,
        price: i128,
        tick: u64,
        fee: i128,
        /// Realised PnL for a close; zero for an open.
        realized: i128,
        closing: bool,
    },
    Cancelled {
        order: u32,
        reason: CancelReason,
        tick: u64,
    },
    Halted {
        tick: u64,
        equity: i128,
        breach: Breach,
    },
    /// An order could not be processed at `tick` because a price was missing.
    PriceMissing { market: u32, tick: u64 },
}

/// What one `advance` call did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// Ticks processed one by one (idle stretches skipped for free are not counted).
    pub ticks: u32,
    pub events: u32,
    pub fills: u32,
    pub halted: bool,
    /// The target was not reached; call again.
    pub more: bool,
}

/// The tick a time falls in.
pub const fn tick_of(t: u64, resolution: u64) -> u64 {
    t - t % resolution
}

/// First tick strictly after `now`: when an intent made at `now` takes effect.
pub fn next_tick(now: u64, resolution: u64) -> Result<u64, EngineError> {
    tick_of(now, resolution)
        .checked_add(resolution)
        .ok_or(EngineError::Math(MathError::Overflow))
}

impl Account {
    /// A fresh account opened at `now` with `config.risk.start` as balance.
    pub fn open(config: &Config, now: u64) -> Result<Account, EngineError> {
        config.validate()?;
        Ok(Account {
            status: Status::Active,
            balance: config.risk.start,
            risk: risk::initial(&config.risk, now)?,
            cursor: tick_of(now, config.resolution),
            next_id: 1,
            positions: [None; MAX_POSITIONS],
            orders: [None; MAX_ORDERS],
        })
    }

    pub fn position(&self, id: u32) -> Option<&Position> {
        self.positions.iter().flatten().find(|p| p.id == id)
    }

    pub fn order(&self, id: u32) -> Option<&Order> {
        self.orders.iter().flatten().find(|o| o.id == id)
    }

    pub fn open_positions(&self) -> usize {
        self.positions.iter().flatten().count()
    }

    fn pending_opens(&self) -> usize {
        self.orders
            .iter()
            .flatten()
            .filter(|o| matches!(o.kind, OrderKind::Open { .. }))
            .count()
    }

    /// Place an order at ledger time `now`.
    ///
    /// The caller must first advance the account as far as prices are final at
    /// `now`, so the checks below see a state that depends only on intents and
    /// prices. Returns the order id and the first tick at which it can fill.
    pub fn place(
        &mut self,
        config: &Config,
        kind: OrderKind,
        now: u64,
    ) -> Result<(u32, u64), EngineError> {
        if self.status != Status::Active {
            return Err(EngineError::NotActive);
        }
        match kind {
            OrderKind::Open {
                market, notional, ..
            } => {
                if market >= config.markets {
                    return Err(EngineError::UnknownMarket);
                }
                if notional <= 0 {
                    return Err(EngineError::InvalidAmount);
                }
                if self.open_positions() + self.pending_opens() >= config.max_positions as usize {
                    return Err(EngineError::SlotsFull);
                }
            }
            OrderKind::Close { position } => {
                if self.position(position).is_none() {
                    return Err(EngineError::PositionNotFound);
                }
                let pending =
                    self.orders.iter().flatten().any(
                        |o| matches!(o.kind, OrderKind::Close { position: p } if p == position),
                    );
                if pending {
                    return Err(EngineError::ClosePending);
                }
            }
        }
        let slot = self
            .orders
            .iter()
            .position(Option::is_none)
            .ok_or(EngineError::TooManyOrders)?;
        let id = self.next_id;
        self.next_id = id
            .checked_add(1)
            .ok_or(EngineError::Math(MathError::Overflow))?;
        let active_from = next_tick(now, config.resolution)?;
        self.orders[slot] = Some(Order {
            id,
            kind,
            active_from,
            cancel_from: NEVER,
        });
        Ok((id, active_from))
    }

    /// Cancel an order at ledger time `now`. Takes effect from the next tick:
    /// the order can still fill at ticks up to and including `now`. Returns
    /// the cancel event when the order is removed at once (it never became active).
    pub fn cancel(
        &mut self,
        config: &Config,
        order_id: u32,
        now: u64,
    ) -> Result<Option<Event>, EngineError> {
        let slot = self
            .orders
            .iter()
            .position(|o| matches!(o, Some(o) if o.id == order_id))
            .ok_or(EngineError::OrderNotFound)?;
        let mut order = self.orders[slot].ok_or(EngineError::OrderNotFound)?;
        if order.cancel_from != NEVER {
            return Err(EngineError::CancelPending);
        }
        let from = next_tick(now, config.resolution)?;
        if from <= order.active_from {
            self.orders[slot] = None;
            return Ok(Some(Event::Cancelled {
                order: order_id,
                reason: CancelReason::User,
                tick: from,
            }));
        }
        order.cancel_from = from;
        self.orders[slot] = Some(order);
        Ok(None)
    }

    /// Process ticks up to `until` (rounded down to a tick). See the module docs.
    pub fn advance<P, S>(
        &mut self,
        config: &Config,
        until: u64,
        max_ticks: u32,
        max_events: u32,
        prices: P,
        sink: S,
    ) -> Result<Report, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        self.run(config, until, max_ticks, max_events, prices, sink, true)
    }

    /// [`Account::advance`] without skipping idle stretches. Only for tests
    /// that check skipping changes nothing.
    #[doc(hidden)]
    pub fn advance_stepwise<P, S>(
        &mut self,
        config: &Config,
        until: u64,
        prices: P,
        sink: S,
    ) -> Result<Report, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        self.run(config, until, u32::MAX, u32::MAX, prices, sink, false)
    }

    #[allow(clippy::too_many_arguments)]
    fn run<P, S>(
        &mut self,
        config: &Config,
        until: u64,
        max_ticks: u32,
        max_events: u32,
        mut prices: P,
        mut sink: S,
        skip_idle: bool,
    ) -> Result<Report, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        let res = config.resolution;
        let target = tick_of(until, res);
        let mut report = Report::default();
        let mut emit = |e: Event, report: &mut Report| {
            report.events = report.events.saturating_add(1);
            if matches!(e, Event::Filled { .. }) {
                report.fills = report.fills.saturating_add(1);
            }
            sink(e);
        };

        while self.cursor < target {
            if self.status == Status::Halted {
                // Nothing can change any more.
                self.cursor = target;
                break;
            }
            if skip_idle && self.open_positions() == 0 {
                // Idle until the first tick at which an order acts. Stepping
                // through these ticks would only roll the day with an
                // unchanged balance, so jumping gives the same state.
                let first_action = self
                    .orders
                    .iter()
                    .flatten()
                    .map(|o| o.active_from.min(o.cancel_from))
                    .min()
                    .unwrap_or(NEVER);
                let jump_to = target.min(first_action.saturating_sub(res));
                if jump_to > self.cursor {
                    self.risk = risk::day_roll(&self.risk, jump_to, self.balance);
                    self.cursor = jump_to;
                    continue;
                }
            }
            if report.ticks >= max_ticks
                || report.events.saturating_add(MAX_EVENTS_PER_TICK) > max_events
            {
                report.more = true;
                break;
            }
            let t = self
                .cursor
                .checked_add(res)
                .ok_or(EngineError::Math(MathError::Overflow))?;
            self.step(config, t, &mut prices, &mut |e| emit(e, &mut report))?;
            self.cursor = t;
            report.ticks += 1;
        }
        report.halted = self.status == Status::Halted;
        Ok(report)
    }

    /// Process tick `t`.
    fn step<P, S>(
        &mut self,
        config: &Config,
        t: u64,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<(), EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        // 1. Day roll.
        self.risk = risk::day_roll(&self.risk, t, self.balance);

        // 2. Orders, in id order.
        for slot in order_slots_by_id(&self.orders) {
            let Some(order) = self.orders[slot] else {
                continue;
            };
            if t >= order.cancel_from {
                self.orders[slot] = None;
                emit(Event::Cancelled {
                    order: order.id,
                    reason: CancelReason::User,
                    tick: t,
                });
                continue;
            }
            if t < order.active_from {
                continue;
            }
            let outcome = match order.kind {
                OrderKind::Open {
                    market,
                    side,
                    notional,
                } => self.fill_open(config, &order, market, side, notional, t, prices, emit)?,
                OrderKind::Close { position } => {
                    self.fill_close(config, &order, position, t, prices, emit)?
                }
            };
            match outcome {
                Outcome::Done => self.orders[slot] = None,
                Outcome::Cancel(reason) => {
                    self.orders[slot] = None;
                    emit(Event::Cancelled {
                        order: order.id,
                        reason,
                        tick: t,
                    });
                }
                Outcome::Wait(market) => {
                    emit(Event::PriceMissing { market, tick: t });
                    let deadline = order.active_from.saturating_add(
                        u64::from(config.max_fill_delay_ticks).saturating_mul(config.resolution),
                    );
                    if t >= deadline {
                        self.orders[slot] = None;
                        emit(Event::Cancelled {
                            order: order.id,
                            reason: CancelReason::NoPrice,
                            tick: t,
                        });
                    }
                }
            }
        }

        // 3. Mark to market and risk test. Skipped if a price is missing.
        if let Some(equity) = self.equity_at(t, prices)? {
            if let Some(breach) = risk::test(&self.risk, &config.risk, equity, self.balance, t)? {
                self.halt(config, t, equity, breach, prices, emit)?;
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_open<P, S>(
        &mut self,
        config: &Config,
        order: &Order,
        market: u32,
        side: Side,
        notional: i128,
        t: u64,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<Outcome, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        let Some(price) = prices(market, t).filter(|p| *p > 0) else {
            return Ok(Outcome::Wait(market));
        };
        // The margin test needs every open position marked at this tick.
        let Some(equity) = self.equity_at(t, prices)? else {
            let missing = self.first_unpriced_market(t, prices).unwrap_or(market);
            return Ok(Outcome::Wait(missing));
        };
        let slot = match self.positions.iter().position(Option::is_none) {
            Some(s) if self.open_positions() < config.max_positions as usize => s,
            _ => return Ok(Outcome::Cancel(CancelReason::Margin)),
        };
        let used = self.used_margin(config)?;
        let needed = used
            .checked_add(required_margin(notional, config.leverage[market as usize])?)
            .ok_or(MathError::Overflow)?;
        if needed > equity {
            return Ok(Outcome::Cancel(CancelReason::Margin));
        }
        let fee = fill_fee(notional, config.fee_ppm)?;
        self.balance = self.balance.checked_sub(fee).ok_or(MathError::Overflow)?;
        self.positions[slot] = Some(Position {
            id: order.id,
            market,
            side,
            notional,
            entry: price,
        });
        emit(Event::Filled {
            order: order.id,
            position: order.id,
            market,
            side,
            notional,
            price,
            tick: t,
            fee,
            realized: 0,
            closing: false,
        });
        Ok(Outcome::Done)
    }

    fn fill_close<P, S>(
        &mut self,
        config: &Config,
        order: &Order,
        position_id: u32,
        t: u64,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<Outcome, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        let Some(slot) = self
            .positions
            .iter()
            .position(|p| matches!(p, Some(p) if p.id == position_id))
        else {
            // Only a halt removes positions, and a halt also removes orders.
            return Ok(Outcome::Cancel(CancelReason::Halt));
        };
        let Some(pos) = self.positions[slot] else {
            return Ok(Outcome::Cancel(CancelReason::Halt));
        };
        let Some(price) = prices(pos.market, t).filter(|p| *p > 0) else {
            return Ok(Outcome::Wait(pos.market));
        };
        self.realize(config, slot, order.id, price, t, emit)?;
        Ok(Outcome::Done)
    }

    /// Close the position in `slot` at `price`: balance += pnl - fee, then
    /// update the trailing floor.
    fn realize<S>(
        &mut self,
        config: &Config,
        slot: usize,
        order_id: u32,
        price: i128,
        t: u64,
        emit: &mut S,
    ) -> Result<(), EngineError>
    where
        S: FnMut(Event),
    {
        let Some(pos) = self.positions[slot] else {
            return Ok(());
        };
        let realized = pnl(pos.side, pos.notional, pos.entry, price)?;
        let fee = fill_fee(pos.notional, config.fee_ppm)?;
        self.balance = self
            .balance
            .checked_add(realized)
            .and_then(|b| b.checked_sub(fee))
            .ok_or(MathError::Overflow)?;
        self.positions[slot] = None;
        self.risk = risk::trailing_lock(&self.risk, &config.risk, self.balance)?;
        emit(Event::Filled {
            order: order_id,
            position: pos.id,
            market: pos.market,
            side: pos.side,
            notional: pos.notional,
            price,
            tick: t,
            fee,
            realized,
            closing: true,
        });
        Ok(())
    }

    /// Breach: close every position at tick `t`, cancel every order, stop.
    fn halt<P, S>(
        &mut self,
        config: &Config,
        t: u64,
        equity: i128,
        breach: Breach,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<(), EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        self.status = Status::Halted;
        emit(Event::Halted {
            tick: t,
            equity,
            breach,
        });
        for slot in position_slots_by_id(&self.positions) {
            let Some(pos) = self.positions[slot] else {
                continue;
            };
            // `equity_at` succeeded at this tick, so every price exists.
            let price = prices(pos.market, t)
                .filter(|p| *p > 0)
                .ok_or(EngineError::Math(MathError::InvalidInput))?;
            self.realize(config, slot, 0, price, t, emit)?;
        }
        for slot in order_slots_by_id(&self.orders) {
            if let Some(order) = self.orders[slot].take() {
                emit(Event::Cancelled {
                    order: order.id,
                    reason: CancelReason::Halt,
                    tick: t,
                });
            }
        }
        Ok(())
    }

    /// Equity with every position marked at tick `t`, or `None` if a price is missing.
    pub fn equity_at<P>(&self, t: u64, prices: &mut P) -> Result<Option<i128>, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
    {
        let mut equity = self.balance;
        for pos in self.positions.iter().flatten() {
            let Some(price) = prices(pos.market, t).filter(|p| *p > 0) else {
                return Ok(None);
            };
            equity = equity
                .checked_add(pnl(pos.side, pos.notional, pos.entry, price)?)
                .ok_or(MathError::Overflow)?;
        }
        Ok(Some(equity))
    }

    /// Margin locked by open positions.
    pub fn used_margin(&self, config: &Config) -> Result<i128, EngineError> {
        let mut total = 0i128;
        for pos in self.positions.iter().flatten() {
            let lev = *config
                .leverage
                .get(pos.market as usize)
                .ok_or(EngineError::UnknownMarket)?;
            total = total
                .checked_add(required_margin(pos.notional, lev)?)
                .ok_or(MathError::Overflow)?;
        }
        Ok(total)
    }

    fn first_unpriced_market<P>(&self, t: u64, prices: &mut P) -> Option<u32>
    where
        P: FnMut(u32, u64) -> Option<i128>,
    {
        self.positions
            .iter()
            .flatten()
            .find(|p| prices(p.market, t).filter(|x| *x > 0).is_none())
            .map(|p| p.market)
    }
}

enum Outcome {
    /// Filled; remove the order.
    Done,
    /// Remove the order with this reason.
    Cancel(CancelReason),
    /// A price for this market is missing; keep waiting.
    Wait(u32),
}

/// Occupied order slots sorted by order id.
fn order_slots_by_id(orders: &[Option<Order>; MAX_ORDERS]) -> SlotList<MAX_ORDERS> {
    sorted_slots(orders, |o| o.id)
}

fn position_slots_by_id(positions: &[Option<Position>; MAX_POSITIONS]) -> SlotList<MAX_POSITIONS> {
    sorted_slots(positions, |p| p.id)
}

fn sorted_slots<T, const N: usize>(items: &[Option<T>; N], key: impl Fn(&T) -> u32) -> SlotList<N> {
    let mut list = SlotList {
        slots: [0; N],
        len: 0,
        next: 0,
    };
    for (i, item) in items.iter().enumerate() {
        if item.is_some() {
            list.slots[list.len] = i;
            list.len += 1;
        }
    }
    // Insertion sort; N is tiny.
    for i in 1..list.len {
        let mut j = i;
        while j > 0 {
            let a = items[list.slots[j - 1]].as_ref().map(&key);
            let b = items[list.slots[j]].as_ref().map(&key);
            if a > b {
                list.slots.swap(j - 1, j);
                j -= 1;
            } else {
                break;
            }
        }
    }
    list
}

/// A fixed-capacity list of slot indices, iterated once.
struct SlotList<const N: usize> {
    slots: [usize; N],
    len: usize,
    next: usize,
}

impl<const N: usize> Iterator for SlotList<N> {
    type Item = usize;
    fn next(&mut self) -> Option<usize> {
        if self.next < self.len {
            self.next += 1;
            Some(self.slots[self.next - 1])
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RES: u64 = 10;
    const T0: u64 = 1_000_000; // aligned

    fn config() -> Config {
        Config {
            risk: RiskParams {
                start: 1_000_000,
                daily_bps: 300,
                trail_bps: 200,
            },
            fee_ppm: 450,
            max_positions: 3,
            max_fill_delay_ticks: 2,
            resolution: RES,
            markets: 2,
            leverage: [5, 2, 1, 1],
        }
    }

    /// Market 0 at 100.0, market 1 at 10.0, no gaps.
    fn flat(market: u32, _t: u64) -> Option<i128> {
        Some(if market == 0 { 100_000 } else { 10_000 })
    }

    fn collect(
        acc: &mut Account,
        cfg: &Config,
        until: u64,
        prices: impl FnMut(u32, u64) -> Option<i128>,
    ) -> std::vec::Vec<Event> {
        let mut out = std::vec::Vec::new();
        acc.advance(cfg, until, u32::MAX, u32::MAX, prices, |e| out.push(e))
            .unwrap();
        out
    }

    fn open_long(n: i128) -> OrderKind {
        OrderKind::Open {
            market: 0,
            side: Side::Long,
            notional: n,
        }
    }

    #[test]
    fn open_state() {
        let cfg = config();
        let acc = Account::open(&cfg, T0 + 3).unwrap();
        assert_eq!(acc.cursor, T0);
        assert_eq!(acc.balance, 1_000_000);
        assert_eq!(acc.status, Status::Active);
        let mut bad = cfg;
        bad.leverage[1] = 0;
        assert_eq!(Account::open(&bad, T0), Err(EngineError::InvalidConfig));
    }

    #[test]
    fn market_order_fills_at_next_tick() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        let (id, from) = acc.place(&cfg, open_long(500_000), T0 + 4).unwrap();
        assert_eq!((id, from), (1, T0 + RES));
        // Nothing happens before the active tick.
        assert!(collect(&mut acc, &cfg, T0 + 9, flat).is_empty());
        let ev = collect(&mut acc, &cfg, T0 + RES, flat);
        let fee = 225; // ceil(500_000 * 450 / 1e6)
        assert_eq!(
            ev,
            [Event::Filled {
                order: 1,
                position: 1,
                market: 0,
                side: Side::Long,
                notional: 500_000,
                price: 100_000,
                tick: T0 + RES,
                fee,
                realized: 0,
                closing: false
            }]
        );
        assert_eq!(acc.balance, 1_000_000 - fee);
        assert_eq!(acc.position(1).unwrap().entry, 100_000);
    }

    #[test]
    fn close_realizes_pnl_and_lifts_floor() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(1_000_000), T0).unwrap();
        collect(&mut acc, &cfg, T0 + RES, flat);
        // +5 % on market 0 from the second tick on.
        let up = |m: u32, t: u64| {
            if m == 0 && t >= T0 + 2 * RES {
                Some(105_000)
            } else {
                flat(m, t)
            }
        };
        acc.place(&cfg, OrderKind::Close { position: 1 }, T0 + RES)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, up);
        assert!(matches!(
            ev[0],
            Event::Filled {
                realized: 50_000,
                closing: true,
                ..
            }
        ));
        assert_eq!(acc.balance, 1_000_000 - 450 + 50_000 - 450);
        assert_eq!(acc.open_positions(), 0);
        // hwm >= start + 2 % locks the floor at start.
        assert_eq!(acc.risk.floor, 1_000_000);
    }

    #[test]
    fn breach_halts_and_closes_everything() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(4_000_000), T0).unwrap();
        collect(&mut acc, &cfg, T0 + RES, flat);
        // Pending at the crash: market 1 has no price from then on, so it waits.
        let open_m1 = OrderKind::Open {
            market: 1,
            side: Side::Short,
            notional: 1_000,
        };
        acc.place(&cfg, open_m1, T0 + RES).unwrap();
        // -1 % on 4M notional = -40_000: below the 2 % trailing floor (980_000).
        let crash = |m: u32, t: u64| match (m, t >= T0 + 2 * RES) {
            (0, true) => Some(99_000),
            (1, true) => None,
            _ => flat(m, t),
        };
        let ev = collect(&mut acc, &cfg, T0 + 5 * RES, crash);
        assert_eq!(acc.status, Status::Halted);
        assert_eq!(acc.open_positions(), 0);
        assert!(acc.orders.iter().all(Option::is_none));
        assert!(ev.iter().any(|e| matches!(
            e,
            Event::Halted {
                breach: Breach::Trailing,
                ..
            }
        )));
        assert!(ev.iter().any(|e| matches!(
            e,
            Event::Cancelled {
                order: 2,
                reason: CancelReason::Halt,
                ..
            }
        )));
        // Orders are processed before the risk test at the crash tick.
        assert_eq!(
            ev[0],
            Event::PriceMissing {
                market: 1,
                tick: T0 + 2 * RES
            }
        );
        // Further advancing is a no-op.
        assert!(collect(&mut acc, &cfg, T0 + 50 * RES, crash).is_empty());
        assert_eq!(
            acc.place(&cfg, open_long(1), T0 + 50 * RES),
            Err(EngineError::NotActive)
        );
    }

    #[test]
    fn margin_and_slots() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        // 5x leverage on 1M equity: 6M notional needs 1.2M margin -> cancelled at fill.
        acc.place(&cfg, open_long(6_000_000), T0).unwrap();
        let ev = collect(&mut acc, &cfg, T0 + RES, flat);
        assert_eq!(
            ev,
            [Event::Cancelled {
                order: 1,
                reason: CancelReason::Margin,
                tick: T0 + RES
            }]
        );
        // Slots count pending opens.
        for _ in 0..3 {
            acc.place(&cfg, open_long(1_000), T0 + RES).unwrap();
        }
        assert_eq!(
            acc.place(&cfg, open_long(1_000), T0 + RES),
            Err(EngineError::SlotsFull)
        );
        assert_eq!(
            acc.place(
                &cfg,
                OrderKind::Open {
                    market: 2,
                    side: Side::Long,
                    notional: 1
                },
                T0
            ),
            Err(EngineError::UnknownMarket)
        );
        assert_eq!(
            acc.place(&cfg, OrderKind::Close { position: 9 }, T0),
            Err(EngineError::PositionNotFound)
        );
    }

    #[test]
    fn missing_price_waits_then_cancels() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(1_000), T0).unwrap();
        let none = |_: u32, _: u64| None;
        let ev = collect(&mut acc, &cfg, T0 + 5 * RES, none);
        // Waits at T0+10, +20; cancelled at +30 (= active_from + 2 ticks).
        assert_eq!(
            ev,
            [
                Event::PriceMissing {
                    market: 0,
                    tick: T0 + RES
                },
                Event::PriceMissing {
                    market: 0,
                    tick: T0 + 2 * RES
                },
                Event::PriceMissing {
                    market: 0,
                    tick: T0 + 3 * RES
                },
                Event::Cancelled {
                    order: 1,
                    reason: CancelReason::NoPrice,
                    tick: T0 + 3 * RES
                },
            ]
        );
    }

    #[test]
    fn cancel_only_affects_future_ticks() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        // Cancelled within the same tick interval: never active.
        acc.place(&cfg, open_long(1_000), T0 + 1).unwrap();
        let ev = acc.cancel(&cfg, 1, T0 + 2).unwrap();
        assert_eq!(
            ev,
            Some(Event::Cancelled {
                order: 1,
                reason: CancelReason::User,
                tick: T0 + RES
            })
        );
        assert!(collect(&mut acc, &cfg, T0 + 5 * RES, flat).is_empty());

        // Waiting for a price, then cancelled: stops at the next tick.
        let gap = |m: u32, t: u64| if t <= T0 + 7 * RES { None } else { flat(m, t) };
        acc.place(&cfg, open_long(1_000), T0 + 5 * RES).unwrap(); // id 2, active at +60
        collect(&mut acc, &cfg, T0 + 6 * RES, gap);
        assert_eq!(acc.cancel(&cfg, 2, T0 + 6 * RES), Ok(None));
        assert_eq!(
            acc.cancel(&cfg, 2, T0 + 6 * RES),
            Err(EngineError::CancelPending)
        );
        let ev = collect(&mut acc, &cfg, T0 + 9 * RES, gap);
        assert_eq!(
            ev,
            [Event::Cancelled {
                order: 2,
                reason: CancelReason::User,
                tick: T0 + 7 * RES
            }]
        );
        assert_eq!(
            acc.cancel(&cfg, 2, T0 + 9 * RES),
            Err(EngineError::OrderNotFound)
        );
    }

    #[test]
    fn bounded_work_and_idle_skip() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        // Idle: a long jump costs no ticks.
        let r = acc
            .advance(&cfg, T0 + 1_000_000, 1, u32::MAX, flat, |_| {})
            .unwrap();
        assert_eq!((r.ticks, r.more), (0, false));
        assert_eq!(acc.cursor, T0 + 1_000_000);
        // With a position every tick counts.
        let now = acc.cursor;
        acc.place(&cfg, open_long(1_000), now).unwrap();
        let r = acc
            .advance(&cfg, now + 100 * RES, 10, u32::MAX, flat, |_| {})
            .unwrap();
        assert_eq!((r.ticks, r.more, acc.cursor), (10, true, now + 10 * RES));
        // A small event budget stops before a tick that might overflow it.
        let r = acc
            .advance(
                &cfg,
                now + 100 * RES,
                10,
                MAX_EVENTS_PER_TICK - 1,
                flat,
                |_| {},
            )
            .unwrap();
        assert_eq!((r.ticks, r.more), (0, true));
    }

    #[test]
    fn day_roll_resets_daily_floor() {
        let cfg = config();
        let day = risk::DAY_SECS;
        let start = 10 * day; // aligned to RES
        let mut acc = Account::open(&cfg, start).unwrap();
        acc.place(&cfg, open_long(1_000_000), start).unwrap();
        collect(&mut acc, &cfg, start + day + RES, flat);
        assert_eq!(acc.risk.day_index, 11);
        assert_eq!(acc.risk.sod, acc.balance);
    }
}
