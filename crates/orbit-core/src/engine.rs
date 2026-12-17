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
//! - **Tick order (T2).** day roll and the price of every open position ->
//!   market orders and triggered stops -> stop loss and take profit -> limit
//!   and stop entries -> risk test. Within each stage orders go in id order. A
//!   breach halts the account and closes everything at that tick.
//! - **Fill price (T3).** Market orders fill at the tick price. A stop entry or
//!   stop loss that the tick price reaches is triggered: from then on it is a
//!   market order, and fills at the price of the *next* tick. Limit entries
//!   and take profits fill at exactly their price, never better, even when the
//!   tick price is better.
//! - **Blind fills (T9).** No order is picked by the price it gets. A tick's
//!   price may be the average of the trades since the tick, and by the end of
//!   that time the market has on average gone further than it says. So an
//!   order that was filled at a price *because of* that price would have part
//!   of the move for nothing. That is why a stop does not fill at the price
//!   that reached it, and why the margin an entry may use is counted from the
//!   prices before the tick: neither the tick price, nor a bracket that fills
//!   at it, changes what fits. For the same reason an active limit entry sets
//!   its margin aside from later ones whether or not it is reached. One exit is
//!   not blind: an account that breaks a loss limit is closed at the price that
//!   broke it. So what a halt leaves is nothing a program may pay or rank by.
//! - **Brackets.** A stop loss / take profit order belongs to a position, or to
//!   the position a pending entry will open (a position's id is the id of the
//!   order that opened it). Placing brackets replaces the position's earlier
//!   brackets from the same tick on. When a position closes, the orders that
//!   belong to it are cancelled with `PositionGone`.
//! - **Missing data (T5).** If its market has no price a market order or
//!   triggered stop entry waits; after `max_fill_delay_ticks` more ticks it is
//!   cancelled with `NoPrice`. Conditional orders (limit, stop, brackets) just
//!   wait, and so does a triggered stop loss. A position keeps the
//!   last price its market had (its mark), and equity, margin and the risk test
//!   use that, so a market without prices never switches the loss limits off.
//!   After [`STALE_SECS`] without a price a close or triggered stop loss fills
//!   at the mark, so a market that is gone for good keeps nobody in.
//! - **Idle accounts (T8).** With `idle_secs` set, an account whose trader has
//!   had no intent accepted for that long expires at the next tick: positions
//!   close at their marks, orders are cancelled and nothing can be placed any
//!   more. An intent made after that time is refused, so it does not matter
//!   whether anybody had advanced the account.
//! - **Bounded work (T6).** `advance` stops after `max_ticks` processed ticks or
//!   when the event budget is nearly spent, and reports `more`. Idle stretches
//!   (no positions, no active orders) are skipped for free.
//! - **Settle-on-touch (T7).** Trader intents go through [`Account::submit`]
//!   with the time they were made (`at`) and the time up to which prices were
//!   final then (`valid_at`). An intent is checked against the state after
//!   every tick up to `valid_at`. If the account is not there yet, the intent
//!   waits in a small queue and `advance` applies it at exactly that point, so
//!   how far a caller had advanced never changes the result.
//! - **Value range.** Start balance <= [`MAX_START`], notional <= [`MAX_NOTIONAL`];
//!   an oracle price outside `1..=MAX_PRICE` counts as missing. Within these
//!   bounds PnL cannot overflow; equity and balance saturate at
//!   +/-[`MAX_VALUE`] (gains are capped, a loss that large is a breach). So no
//!   tick can fail on trader input or oracle data: `advance` only returns an
//!   error for an invalid config.
//!

use crate::margin::required_margin;
use crate::pnl::{fill_fee, pnl, Side};
use crate::risk::{self, Breach, RiskParams, RiskState};
use crate::MathError;

/// Most markets one account can trade.
pub const MAX_MARKETS: usize = 4;
/// Most open positions per account.
pub const MAX_POSITIONS: usize = 5;
/// Most live orders per account: room for an entry or close and brackets per
/// position, plus brackets being replaced.
pub const MAX_ORDERS: usize = 12;
/// Most trader intents waiting for the account to catch up.
pub const MAX_INTENTS: usize = 4;
/// `cancel_from` of an order nobody has cancelled, and when an account that
/// does not expire does.
pub const NEVER: u64 = u64::MAX;
/// After this many seconds without a price a position can be closed at the
/// last one. Long enough to wait for a feed that is only late.
pub const STALE_SECS: u64 = 86_400;
/// Largest start balance.
pub const MAX_START: i128 = 1_000_000_000_000_000; // 1e15
/// Largest order notional.
pub const MAX_NOTIONAL: i128 = 100_000_000_000_000_000; // 1e17
/// Largest usable oracle price; larger prices count as missing.
pub const MAX_PRICE: i128 = 1_000_000_000_000_000_000_000; // 1e21
/// Equity and balance saturate at +/- this value.
pub const MAX_VALUE: i128 = 1_000_000_000_000_000_000_000_000_000_000; // 1e30

/// A price the engine can use: `1..=MAX_PRICE`, otherwise treated as missing.
fn usable(p: Option<i128>) -> Option<i128> {
    p.filter(|p| (1..=MAX_PRICE).contains(p))
}

fn clamp_value(v: i128) -> i128 {
    v.clamp(-MAX_VALUE, MAX_VALUE)
}

/// Upper bound on the events one processed tick can emit: two per queued
/// intent applied before it, a price-missing or trigger and a cancel per order,
/// a close per position and the halt itself.
pub const MAX_EVENTS_PER_TICK: u32 = (2 * MAX_INTENTS + 2 * MAX_ORDERS + MAX_POSITIONS + 1) as u32;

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
    /// The intent queue is full; advance the account first.
    QueueFull,
    /// A limit, stop or bracket price outside `1..=MAX_PRICE`, or brackets
    /// with neither a stop loss nor a take profit.
    InvalidPrice,
    /// A stop loss on the wrong side of the take profit.
    BracketsCrossed,
    /// Made too long after the account's last intent; it has expired.
    Expired,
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
    /// Seconds after its last accepted intent at which the account expires;
    /// 0 for never.
    pub idle_secs: u64,
}

impl Config {
    pub fn validate(&self) -> Result<(), EngineError> {
        self.risk
            .validate()
            .map_err(|_| EngineError::InvalidConfig)?;
        let markets = self.markets as usize;
        let ok = self.risk.start <= MAX_START
            && self.fee_ppm < 1_000_000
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
    /// A loss limit was broken.
    Halted,
    /// Its trader did nothing for `idle_secs`.
    Expired,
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
    /// Open once the tick price is at `price` or better (at most `price` for a
    /// long, at least for a short); fills at exactly `price`.
    Limit {
        market: u32,
        side: Side,
        notional: i128,
        price: i128,
    },
    /// Open at market once the tick price reaches `price` (at least `price`
    /// for a long, at most for a short): fills at the next tick's price.
    Stop {
        market: u32,
        side: Side,
        notional: i128,
        price: i128,
    },
    /// Stop loss and take profit of a position, or of the position the
    /// pending entry with this id will open. The stop loss is checked first;
    /// once reached, it closes the position at the next tick's price and the
    /// take profit no longer counts. The take profit fills at its price.
    Brackets {
        position: u32,
        stop_loss: Option<i128>,
        take_profit: Option<i128>,
    },
}

/// How an entry order fills.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Entry {
    /// At the tick price: a market order, or a stop that was triggered before.
    Market,
    /// At exactly this price, once the tick price is there or better.
    Limit(i128),
}

/// Whether `price` has reached a stop at `at` that buys (from below) or
/// sells (from above).
fn reaches_stop(buys: bool, price: i128, at: i128) -> bool {
    if buys {
        price >= at
    } else {
        price <= at
    }
}

/// Whether `price` is good enough for a limit at `at` to buy or sell.
fn reaches_limit(buys: bool, price: i128, at: i128) -> bool {
    reaches_stop(!buys, price, at)
}

impl OrderKind {
    /// Market, side and notional of an order that opens a position.
    pub fn opening(&self) -> Option<(u32, Side, i128)> {
        match *self {
            OrderKind::Open {
                market,
                side,
                notional,
            }
            | OrderKind::Limit {
                market,
                side,
                notional,
                ..
            }
            | OrderKind::Stop {
                market,
                side,
                notional,
                ..
            } => Some((market, side, notional)),
            _ => None,
        }
    }

    /// The checks that need no account state.
    fn check(&self, config: &Config) -> Result<(), EngineError> {
        if let Some((market, _, notional)) = self.opening() {
            if market >= config.markets {
                return Err(EngineError::UnknownMarket);
            }
            if notional <= 0 || notional > MAX_NOTIONAL {
                return Err(EngineError::InvalidAmount);
            }
        }
        let priced = |p: i128| usable(Some(p)).is_some();
        let ok = match *self {
            OrderKind::Limit { price, .. } | OrderKind::Stop { price, .. } => priced(price),
            OrderKind::Brackets {
                stop_loss,
                take_profit,
                ..
            } => {
                (stop_loss.is_some() || take_profit.is_some())
                    && stop_loss.is_none_or(priced)
                    && take_profit.is_none_or(priced)
            }
            OrderKind::Open { .. } | OrderKind::Close { .. } => true,
        };
        if ok {
            Ok(())
        } else {
            Err(EngineError::InvalidPrice)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub id: u32,
    pub kind: OrderKind,
    /// First tick at which the order can fill.
    pub active_from: u64,
    /// First tick at which the order is cancelled; [`NEVER`] if not cancelled.
    pub cancel_from: u64,
    /// A stop entry, or brackets whose stop loss, the price has reached: a
    /// market order from `active_from` on.
    pub triggered: bool,
}

impl Order {
    /// The stage of a tick in which the order is processed (T2).
    fn stage(&self) -> u8 {
        match self.kind {
            OrderKind::Open { .. } | OrderKind::Close { .. } => 0,
            OrderKind::Stop { .. } | OrderKind::Brackets { .. } if self.triggered => 0,
            OrderKind::Brackets { .. } => 1,
            OrderKind::Limit { .. } | OrderKind::Stop { .. } => 2,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    /// Equal to the id of the order that opened it.
    pub id: u32,
    pub market: u32,
    pub side: Side,
    pub notional: i128,
    pub entry: i128,
    /// The last price its market had, and the tick that price is of.
    pub mark: i128,
    pub marked_at: u64,
}

/// A trader intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IntentKind {
    Place(OrderKind),
    Cancel(u32),
}

/// An intent waiting for the account to reach `valid_at`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Intent {
    /// Ledger time the intent was made. Orders take effect from `next_tick(at)`.
    pub at: u64,
    /// The intent is checked against the state after every tick up to this time.
    pub valid_at: u64,
    pub kind: IntentKind,
}

/// What [`Account::submit`] did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Submitted {
    Placed {
        order: u32,
        active_from: u64,
    },
    /// A cancel: the order does nothing from tick `cancel_from` on. `removed`
    /// is the event if it was removed at once.
    Cancelled {
        cancel_from: u64,
        removed: Option<Event>,
    },
    /// Waiting for the account to reach `valid_at`; an order would take
    /// effect from `active_from`.
    Queued {
        active_from: u64,
    },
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
    /// Queued intents, oldest first, packed at the front.
    pub intents: [Option<Intent>; MAX_INTENTS],
    /// Ledger time of the last accepted intent, or of the opening.
    pub touched_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelReason {
    User,
    NoPrice,
    Margin,
    Halt,
    /// The position the order belonged to was closed.
    PositionGone,
    /// The account expired.
    Expired,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// An order filled, or (with `order == 0`) a position was closed because
    /// the account halted or expired.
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
    /// `price`, its market's at `tick`, reached a stop entry or stop loss: it
    /// fills at the next price.
    Triggered { order: u32, price: i128, tick: u64 },
    Halted {
        tick: u64,
        equity: i128,
        breach: Breach,
    },
    /// The account's trader did nothing for too long.
    Expired { tick: u64, equity: i128 },
    /// An order could not be processed at `tick` because a price was missing.
    PriceMissing { market: u32, tick: u64 },
    /// A queued intent placed an order.
    Placed {
        order: u32,
        kind: OrderKind,
        active_from: u64,
        at: u64,
    },
    /// A queued cancel was accepted: the order does nothing from tick
    /// `cancel_from` on (a `Cancelled` event follows if it was removed at once).
    CancelAccepted {
        order: u32,
        cancel_from: u64,
        at: u64,
    },
    /// A queued intent failed its checks; nothing changed.
    Rejected { at: u64, error: EngineError },
}

/// What one `advance` call did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// Ticks processed one by one (idle stretches skipped for free are not counted).
    pub ticks: u32,
    pub events: u32,
    pub fills: u32,
    /// The target was not reached; call again.
    pub more: bool,
}

/// The tick a time falls in.
pub const fn tick_of(t: u64, resolution: u64) -> u64 {
    t - t % resolution
}

/// First tick at or after `t`.
const fn tick_from(t: u64, resolution: u64) -> u64 {
    match t % resolution {
        0 => t,
        rest => t.saturating_add(resolution - rest),
    }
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
            intents: [None; MAX_INTENTS],
            touched_at: now,
        })
    }

    /// When the account expires if its trader does nothing until then;
    /// [`NEVER`] if it does not.
    pub fn expires_at(&self, config: &Config) -> u64 {
        match config.idle_secs {
            0 => NEVER,
            idle => self.touched_at.saturating_add(idle),
        }
    }

    /// Whether the account takes an intent made at `now`.
    fn accepts(&self, config: &Config, now: u64) -> Result<(), EngineError> {
        if self.status != Status::Active {
            return Err(EngineError::NotActive);
        }
        if now >= self.expires_at(config) {
            return Err(EngineError::Expired);
        }
        Ok(())
    }

    pub fn position(&self, id: u32) -> Option<&Position> {
        self.positions.iter().flatten().find(|p| p.id == id)
    }

    pub fn order(&self, id: u32) -> Option<&Order> {
        self.orders.iter().flatten().find(|o| o.id == id)
    }

    /// Open positions in id order, whatever slots they are in.
    pub fn positions_by_id(&self) -> impl Iterator<Item = &Position> {
        position_slots_by_id(&self.positions).filter_map(|slot| self.positions[slot].as_ref())
    }

    /// Live orders in id order, whatever slots they are in.
    pub fn orders_by_id(&self) -> impl Iterator<Item = &Order> {
        order_slots_by_id(&self.orders).filter_map(|slot| self.orders[slot].as_ref())
    }

    pub fn open_positions(&self) -> usize {
        self.positions.iter().flatten().count()
    }

    fn pending_opens(&self) -> usize {
        self.orders
            .iter()
            .flatten()
            .filter(|o| o.kind.opening().is_some())
            .count()
    }

    /// Side of the position `id`, or of the position the pending entry `id`
    /// will open.
    fn side_of(&self, id: u32) -> Option<Side> {
        self.position(id)
            .map(|p| p.side)
            .or_else(|| self.order(id)?.kind.opening().map(|(_, side, _)| side))
    }

    /// Submit a trader intent made at ledger time `at`, when prices were final
    /// up to `valid_at` (`<= at`). Applied at once if the account has reached
    /// `valid_at` and nothing is queued; otherwise queued. Checks that need no
    /// state (market, amount) fail at once either way.
    pub fn submit(
        &mut self,
        config: &Config,
        kind: IntentKind,
        at: u64,
        valid_at: u64,
    ) -> Result<Submitted, EngineError> {
        if valid_at > at {
            return Err(EngineError::Math(MathError::InvalidInput));
        }
        if let IntentKind::Place(order) = kind {
            order.check(config)?;
        }
        if self.intents[0].is_none() && self.cursor >= tick_of(valid_at, config.resolution) {
            return self.apply(config, kind, at);
        }
        let slot = self
            .intents
            .iter()
            .position(Option::is_none)
            .ok_or(EngineError::QueueFull)?;
        self.intents[slot] = Some(Intent { at, valid_at, kind });
        Ok(Submitted::Queued {
            active_from: next_tick(at, config.resolution)?,
        })
    }

    fn apply(
        &mut self,
        config: &Config,
        kind: IntentKind,
        at: u64,
    ) -> Result<Submitted, EngineError> {
        match kind {
            IntentKind::Place(k) => self
                .place(config, k, at)
                .map(|(order, active_from)| Submitted::Placed { order, active_from }),
            IntentKind::Cancel(id) => Ok(Submitted::Cancelled {
                removed: self.cancel(config, id, at)?,
                cancel_from: next_tick(at, config.resolution)?,
            }),
        }
    }

    /// Apply queued intents whose `valid_at` tick the cursor has reached.
    fn apply_due_intents<S: FnMut(Event)>(&mut self, config: &Config, emit: &mut S) {
        while let Some(intent) = self.intents[0] {
            if tick_of(intent.valid_at, config.resolution) > self.cursor {
                break;
            }
            self.intents.copy_within(1.., 0);
            self.intents[MAX_INTENTS - 1] = None;
            match self.apply(config, intent.kind, intent.at) {
                Ok(Submitted::Placed { order, active_from }) => {
                    if let IntentKind::Place(kind) = intent.kind {
                        emit(Event::Placed {
                            order,
                            kind,
                            active_from,
                            at: intent.at,
                        });
                    }
                }
                Ok(Submitted::Cancelled {
                    cancel_from,
                    removed,
                }) => {
                    if let IntentKind::Cancel(order) = intent.kind {
                        emit(Event::CancelAccepted {
                            order,
                            cancel_from,
                            at: intent.at,
                        });
                    }
                    if let Some(e) = removed {
                        emit(e);
                    }
                }
                Ok(Submitted::Queued { .. }) => {}
                Err(error) => emit(Event::Rejected {
                    at: intent.at,
                    error,
                }),
            }
        }
    }

    /// Place an order at ledger time `now`.
    ///
    /// The caller must first advance the account as far as prices are final at
    /// `now`, so the checks below see a state that depends only on intents and
    /// prices. Returns the order id and the first tick at which it can fill.
    /// Brackets replace the position's earlier brackets from that tick on.
    pub fn place(
        &mut self,
        config: &Config,
        kind: OrderKind,
        now: u64,
    ) -> Result<(u32, u64), EngineError> {
        self.accepts(config, now)?;
        kind.check(config)?;
        match kind {
            OrderKind::Open { .. } | OrderKind::Limit { .. } | OrderKind::Stop { .. } => {
                if self.open_positions() + self.pending_opens() >= config.max_positions as usize {
                    return Err(EngineError::SlotsFull);
                }
            }
            OrderKind::Brackets {
                position,
                stop_loss,
                take_profit,
            } => {
                let side = self
                    .side_of(position)
                    .ok_or(EngineError::PositionNotFound)?;
                if let (Some(sl), Some(tp)) = (stop_loss, take_profit) {
                    let crossed = match side {
                        Side::Long => sl >= tp,
                        Side::Short => sl <= tp,
                    };
                    if crossed {
                        return Err(EngineError::BracketsCrossed);
                    }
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
        if let OrderKind::Brackets { position, .. } = kind {
            // The earlier brackets of this position stop where these start.
            for o in self.orders.iter_mut().flatten() {
                if matches!(o.kind, OrderKind::Brackets { position: p, .. } if p == position)
                    && o.cancel_from == NEVER
                {
                    o.cancel_from = active_from;
                }
            }
        }
        self.orders[slot] = Some(Order {
            id,
            kind,
            active_from,
            cancel_from: NEVER,
            triggered: false,
        });
        self.touched_at = now;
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
        self.accepts(config, now)?;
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
        self.touched_at = now;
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
            self.apply_due_intents(config, &mut |e| emit(e, &mut report));
            if self.status != Status::Active {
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
                // Stop where the next queued intent is due, too, and before the
                // tick at which the account expires.
                let first_intent = self.intents[0].map_or(NEVER, |i| tick_of(i.valid_at, res));
                let expiry = tick_from(self.expires_at(config), res);
                let jump_to = target
                    .min(first_action.min(expiry).saturating_sub(res))
                    .min(first_intent);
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
        self.apply_due_intents(config, &mut |e| emit(e, &mut report));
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
        // 1. Day roll, and the price of every open position whose market has
        // one. What entries may use as margin is counted before that (T9).
        self.risk = risk::day_roll(&self.risk, t, self.balance);
        let mut free = self.equity()?.saturating_sub(self.used_margin(config)?);
        for pos in self.positions.iter_mut().flatten() {
            if let Some(price) = usable(prices(pos.market, t)) {
                pos.mark = price;
                pos.marked_at = t;
            }
        }

        // 2. Market orders and triggered stops, 3. brackets, 4. limit and stop
        // entries; each in id order. None acts any more on an account that
        // expires here.
        let expires = t >= self.expires_at(config);
        if !expires {
            for stage in 0..3 {
                self.process_orders(config, stage, t, &mut free, prices, emit)?;
            }
        }

        // 5. Risk test, also of an account that expires.
        let equity = self.equity()?;
        if let Some(breach) = risk::test(&self.risk, &config.risk, equity, self.balance, t)? {
            emit(Event::Halted {
                tick: t,
                equity,
                breach,
            });
            self.end(config, Status::Halted, CancelReason::Halt, t, emit)?;
        } else if expires {
            emit(Event::Expired { tick: t, equity });
            self.end(config, Status::Expired, CancelReason::Expired, t, emit)?;
        }
        Ok(())
    }

    /// Process the orders of one stage of tick `t`. `free` is the margin that
    /// entries may still use at this tick.
    fn process_orders<P, S>(
        &mut self,
        config: &Config,
        stage: u8,
        t: u64,
        free: &mut i128,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<(), EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        for slot in order_slots_by_id(&self.orders) {
            let Some(order) = self.orders[slot] else {
                continue;
            };
            if order.stage() != stage {
                continue;
            }
            if t >= order.cancel_from {
                self.remove(slot, CancelReason::User, t, emit);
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
                } => self.fill_open(
                    config,
                    &order,
                    (market, side, notional),
                    Entry::Market,
                    t,
                    free,
                    prices,
                    emit,
                )?,
                OrderKind::Limit {
                    market,
                    side,
                    notional,
                    price,
                } => self.fill_open(
                    config,
                    &order,
                    (market, side, notional),
                    Entry::Limit(price),
                    t,
                    free,
                    prices,
                    emit,
                )?,
                OrderKind::Stop {
                    market,
                    side,
                    notional,
                    ..
                } if order.triggered => self.fill_open(
                    config,
                    &order,
                    (market, side, notional),
                    Entry::Market,
                    t,
                    free,
                    prices,
                    emit,
                )?,
                OrderKind::Stop {
                    market,
                    side,
                    price: at,
                    ..
                } => match usable(prices(market, t)) {
                    Some(mark) if reaches_stop(side == Side::Long, mark, at) => {
                        Outcome::Trigger(mark)
                    }
                    _ => Outcome::Keep,
                },
                OrderKind::Close { position } => {
                    self.fill_close(config, &order, position, t, free, emit)?
                }
                OrderKind::Brackets { position, .. } if order.triggered => {
                    match self.fill_close(config, &order, position, t, free, emit)? {
                        // However long the price takes, the stop loss stays.
                        Outcome::Wait(_) => Outcome::Keep,
                        outcome => outcome,
                    }
                }
                OrderKind::Brackets {
                    position,
                    stop_loss,
                    take_profit,
                } => {
                    self.fill_brackets(config, &order, position, (stop_loss, take_profit), t, emit)?
                }
            };
            match outcome {
                Outcome::Keep => {}
                Outcome::Trigger(price) => {
                    self.orders[slot] = Some(Order {
                        triggered: true,
                        active_from: t.saturating_add(config.resolution),
                        ..order
                    });
                    emit(Event::Triggered {
                        order: order.id,
                        price,
                        tick: t,
                    });
                }
                Outcome::Done => self.orders[slot] = None,
                Outcome::Cancel(reason) => self.remove(slot, reason, t, emit),
                Outcome::Wait(market) => {
                    emit(Event::PriceMissing { market, tick: t });
                    let deadline = order.active_from.saturating_add(
                        u64::from(config.max_fill_delay_ticks).saturating_mul(config.resolution),
                    );
                    if t >= deadline {
                        self.remove(slot, CancelReason::NoPrice, t, emit);
                    }
                }
            }
        }
        Ok(())
    }

    /// Cancel the order in `slot` unfilled. An entry takes its brackets with it.
    fn remove<S: FnMut(Event)>(&mut self, slot: usize, reason: CancelReason, t: u64, emit: &mut S) {
        let Some(order) = self.orders[slot].take() else {
            return;
        };
        emit(Event::Cancelled {
            order: order.id,
            reason,
            tick: t,
        });
        if order.kind.opening().is_some() {
            self.drop_orders_of(order.id, order.id, t, emit);
        }
    }

    /// Open a position if the order's price is there and its margin and fee fit
    /// into `free`. Both the order it fills in and what it may use are settled
    /// without the tick's price (T9).
    #[allow(clippy::too_many_arguments)]
    fn fill_open<P, S>(
        &mut self,
        config: &Config,
        order: &Order,
        (market, side, notional): (u32, Side, i128),
        entry: Entry,
        t: u64,
        free: &mut i128,
        prices: &mut P,
        emit: &mut S,
    ) -> Result<Outcome, EngineError>
    where
        P: FnMut(u32, u64) -> Option<i128>,
        S: FnMut(Event),
    {
        let fee = fill_fee(notional, config.fee_ppm)?;
        let needed = locked_margin(config, market, notional)?
            .checked_add(fee)
            .ok_or(MathError::Overflow)?;
        let fits = needed <= *free;
        let mark = usable(prices(market, t));
        let (mark, fill) = match (entry, mark) {
            // It waits for a price, with a deadline.
            (Entry::Market, None) => return Ok(Outcome::Wait(market)),
            (Entry::Market, Some(mark)) => (mark, mark),
            (Entry::Limit(px), Some(mark)) if reaches_limit(side == Side::Long, mark, px) => {
                (mark, px)
            }
            (Entry::Limit(_), _) => {
                // Later entries find what they would if it had filled:
                // otherwise they would fit at some prices and not at others.
                if fits {
                    *free = free.saturating_sub(needed);
                }
                return Ok(Outcome::Keep);
            }
        };
        let slot = match self.positions.iter().position(Option::is_none) {
            Some(s) if fits && self.open_positions() < config.max_positions as usize => s,
            _ => return Ok(Outcome::Cancel(CancelReason::Margin)),
        };
        *free = free.saturating_sub(needed);
        self.balance = clamp_value(self.balance.saturating_sub(fee));
        self.positions[slot] = Some(Position {
            id: order.id,
            market,
            side,
            notional,
            entry: fill,
            mark,
            marked_at: t,
        });
        emit(Event::Filled {
            order: order.id,
            position: order.id,
            market,
            side,
            notional,
            price: fill,
            tick: t,
            fee,
            realized: 0,
            closing: false,
        });
        Ok(Outcome::Done)
    }

    /// Stop loss first (the position closes at the next tick's price), then take
    /// profit (it closes at once, at that price).
    #[allow(clippy::too_many_arguments)]
    fn fill_brackets<S: FnMut(Event)>(
        &mut self,
        config: &Config,
        order: &Order,
        position_id: u32,
        (stop_loss, take_profit): (Option<i128>, Option<i128>),
        t: u64,
        emit: &mut S,
    ) -> Result<Outcome, EngineError> {
        let Some(slot) = self.position_slot(position_id) else {
            // Waiting for its entry to fill, unless that entry is gone.
            let pending = self
                .order(position_id)
                .is_some_and(|o| o.kind.opening().is_some());
            return Ok(if pending {
                Outcome::Keep
            } else {
                Outcome::Cancel(CancelReason::PositionGone)
            });
        };
        let Some(pos) = self.positions[slot] else {
            return Ok(Outcome::Keep);
        };
        if pos.marked_at != t {
            return Ok(Outcome::Keep); // no price at this tick
        }
        // Getting out of a short is buying.
        let buys = pos.side == Side::Short;
        let fill = match (stop_loss, take_profit) {
            (Some(sl), _) if reaches_stop(buys, pos.mark, sl) => {
                return Ok(Outcome::Trigger(pos.mark));
            }
            (_, Some(tp)) if reaches_limit(buys, pos.mark, tp) => tp,
            _ => return Ok(Outcome::Keep),
        };
        self.realize(config, slot, order.id, fill, t, emit)?;
        self.drop_orders_of(pos.id, order.id, t, emit);
        Ok(Outcome::Done)
    }

    fn position_slot(&self, id: u32) -> Option<usize> {
        self.positions
            .iter()
            .position(|p| matches!(p, Some(p) if p.id == id))
    }

    /// Cancel the closes and brackets of a position that was just closed by
    /// order `except`.
    fn drop_orders_of<S: FnMut(Event)>(
        &mut self,
        position: u32,
        except: u32,
        t: u64,
        emit: &mut S,
    ) {
        for slot in order_slots_by_id(&self.orders) {
            let Some(order) = self.orders[slot] else {
                continue;
            };
            let belongs = matches!(
                order.kind,
                OrderKind::Close { position: p } | OrderKind::Brackets { position: p, .. }
                    if p == position
            );
            if belongs && order.id != except {
                self.orders[slot] = None;
                emit(Event::Cancelled {
                    order: order.id,
                    reason: CancelReason::PositionGone,
                    tick: t,
                });
            }
        }
    }

    /// At the tick price, or at the last one of a market without prices for
    /// [`STALE_SECS`]. The margin it held is `free` for the orders after it;
    /// what it made at this tick is not, until the next one (T9).
    fn fill_close<S: FnMut(Event)>(
        &mut self,
        config: &Config,
        order: &Order,
        position_id: u32,
        t: u64,
        free: &mut i128,
        emit: &mut S,
    ) -> Result<Outcome, EngineError> {
        // A close of a position that is gone was already dropped with it;
        // this is only a fallback.
        let Some(slot) = self.position_slot(position_id) else {
            return Ok(Outcome::Cancel(CancelReason::PositionGone));
        };
        let Some(pos) = self.positions[slot] else {
            return Ok(Outcome::Cancel(CancelReason::PositionGone));
        };
        let age = t.saturating_sub(pos.marked_at);
        if age > 0 && age < STALE_SECS {
            return Ok(Outcome::Wait(pos.market));
        }
        *free = free
            .saturating_add(locked_margin(config, pos.market, pos.notional)?)
            .saturating_sub(fill_fee(pos.notional, config.fee_ppm)?);
        self.realize(config, slot, order.id, pos.mark, t, emit)?;
        self.drop_orders_of(pos.id, order.id, t, emit);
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
        self.balance = clamp_value(self.balance.saturating_add(realized).saturating_sub(fee));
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

    /// Stop for good at tick `t`: close every position at its mark and cancel
    /// every order.
    fn end<S: FnMut(Event)>(
        &mut self,
        config: &Config,
        status: Status,
        reason: CancelReason,
        t: u64,
        emit: &mut S,
    ) -> Result<(), EngineError> {
        self.status = status;
        for slot in position_slots_by_id(&self.positions) {
            if let Some(pos) = self.positions[slot] {
                self.realize(config, slot, 0, pos.mark, t, emit)?;
            }
        }
        for slot in order_slots_by_id(&self.orders) {
            if let Some(order) = self.orders[slot].take() {
                emit(Event::Cancelled {
                    order: order.id,
                    reason,
                    tick: t,
                });
            }
        }
        Ok(())
    }

    /// Equity at the cursor, with every position at its mark.
    pub fn equity(&self) -> Result<i128, EngineError> {
        let mut equity = self.balance;
        for pos in self.positions.iter().flatten() {
            // Capped one by one: the sum then never saturates, which would make
            // it depend on the order the positions are stored in.
            let pnl = clamp_value(pnl(pos.side, pos.notional, pos.entry, pos.mark)?);
            equity = equity.saturating_add(pnl);
        }
        Ok(clamp_value(equity))
    }

    /// Margin locked by open positions.
    pub fn used_margin(&self, config: &Config) -> Result<i128, EngineError> {
        let mut total = 0i128;
        for pos in self.positions.iter().flatten() {
            total = total
                .checked_add(locked_margin(config, pos.market, pos.notional)?)
                .ok_or(MathError::Overflow)?;
        }
        Ok(total)
    }
}

/// Margin a position of `notional` in `market` locks.
fn locked_margin(config: &Config, market: u32, notional: i128) -> Result<i128, EngineError> {
    let leverage = *config
        .leverage
        .get(market as usize)
        .ok_or(EngineError::UnknownMarket)?;
    Ok(required_margin(notional, leverage)?)
}

enum Outcome {
    /// Its price is not there at this tick; keep the order.
    Keep,
    /// This price reached its stop: it is a market order from the next tick on.
    Trigger(i128),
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
            idle_secs: 0,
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

    /// Regression: a huge order next to an open position used to overflow in
    /// the margin sum and make every later advance fail, so the account could
    /// never halt.
    #[test]
    fn extreme_values_never_fail_a_tick() {
        let mut cfg = config();
        cfg.leverage = [1, 1, 1, 1];
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(1_000), T0).unwrap();
        collect(&mut acc, &cfg, T0 + RES, flat);
        assert_eq!(acc.open_positions(), 1);
        assert_eq!(
            acc.place(&cfg, open_long(MAX_NOTIONAL + 1), T0 + RES),
            Err(EngineError::InvalidAmount)
        );
        acc.place(&cfg, open_long(MAX_NOTIONAL), T0 + RES).unwrap();
        // Absurd prices count as missing; the order waits, then is cancelled.
        let wild = |_: u32, t: u64| {
            Some(if t == T0 + 2 * RES {
                MAX_PRICE + 1
            } else {
                100_000
            })
        };
        let ev = collect(&mut acc, &cfg, T0 + 3 * RES, wild);
        assert!(ev.contains(&Event::PriceMissing {
            market: 0,
            tick: T0 + 2 * RES
        }));
        assert!(ev.contains(&Event::Cancelled {
            order: 2,
            reason: CancelReason::Margin,
            tick: T0 + 3 * RES
        }));
        // A position marked at the largest usable price does not overflow either.
        let top = |_: u32, _: u64| Some(MAX_PRICE);
        collect(&mut acc, &cfg, T0 + 5 * RES, top);
        assert_eq!(acc.positions.iter().flatten().count(), 1);
        assert!(acc.equity().unwrap() <= MAX_VALUE);
    }

    /// The fee of an open must be covered on top of its margin.
    #[test]
    fn margin_check_includes_the_fee() {
        let mut cfg = config();
        cfg.leverage = [1, 1, 1, 1];
        cfg.fee_ppm = 10_000; // 1 %
        let mut acc = Account::open(&cfg, T0).unwrap();
        // Margin 1M equals equity, but the 10k fee is not covered.
        acc.place(&cfg, open_long(1_000_000), T0).unwrap();
        let ev = collect(&mut acc, &cfg, T0 + RES, flat);
        assert_eq!(
            ev,
            [Event::Cancelled {
                order: 1,
                reason: CancelReason::Margin,
                tick: T0 + RES
            }]
        );
        // 990,099 + fee 9,901 = 1,000,000: just fits.
        acc.place(&cfg, open_long(990_099), T0 + RES).unwrap();
        collect(&mut acc, &cfg, T0 + 2 * RES, flat);
        assert_eq!(acc.open_positions(), 1);
        assert!(acc.equity().unwrap() >= acc.used_margin(&cfg).unwrap());
    }

    /// An intent made while the account is behind waits in the queue and is
    /// applied at exactly the state the caller could have seen.
    #[test]
    fn queued_intent_matches_direct() {
        let cfg = config();
        let at = T0 + 5 * RES + 3;
        let valid_at = at - 2;
        // Direct: advance first, then submit.
        let mut direct = Account::open(&cfg, T0).unwrap();
        direct.place(&cfg, open_long(10_000), T0).unwrap();
        let mut ev_direct = collect(&mut direct, &cfg, valid_at, flat);
        let r = direct
            .submit(
                &cfg,
                IntentKind::Place(OrderKind::Close { position: 1 }),
                at,
                valid_at,
            )
            .unwrap();
        assert_eq!(
            r,
            Submitted::Placed {
                order: 2,
                active_from: T0 + 6 * RES
            }
        );
        ev_direct.extend(collect(&mut direct, &cfg, T0 + 9 * RES, flat));

        // Queued: submit without advancing; advance later in small pieces.
        let mut queued = Account::open(&cfg, T0).unwrap();
        queued.place(&cfg, open_long(10_000), T0).unwrap();
        let r = queued
            .submit(
                &cfg,
                IntentKind::Place(OrderKind::Close { position: 1 }),
                at,
                valid_at,
            )
            .unwrap();
        assert_eq!(
            r,
            Submitted::Queued {
                active_from: T0 + 6 * RES
            }
        );
        let mut ev_queued = std::vec::Vec::new();
        while queued.cursor < T0 + 9 * RES {
            queued
                .advance(&cfg, T0 + 9 * RES, 2, u32::MAX, flat, |e| ev_queued.push(e))
                .unwrap();
        }
        assert!(ev_queued.contains(&Event::Placed {
            order: 2,
            kind: OrderKind::Close { position: 1 },
            active_from: T0 + 6 * RES,
            at
        }));
        ev_queued.retain(|e| !matches!(e, Event::Placed { .. }));
        assert_eq!(queued, direct);
        assert_eq!(ev_queued, ev_direct);

        // A queued intent that fails its checks is reported and changes nothing.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.submit(&cfg, IntentKind::Cancel(7), T0 + 3 * RES, T0 + 3 * RES)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, flat);
        assert_eq!(
            ev,
            [Event::Rejected {
                at: T0 + 3 * RES,
                error: EngineError::OrderNotFound
            }]
        );
        // The queue is bounded.
        for _ in 0..MAX_INTENTS {
            acc.submit(&cfg, IntentKind::Cancel(7), T0 + 9 * RES, T0 + 9 * RES)
                .unwrap();
        }
        assert_eq!(
            acc.submit(&cfg, IntentKind::Cancel(7), T0 + 9 * RES, T0 + 9 * RES),
            Err(EngineError::QueueFull)
        );
    }

    /// Market 0 follows `px[k]` at tick `T0 + k * RES` (the last value after
    /// that); market 1 is flat.
    fn path(px: &[i128]) -> impl FnMut(u32, u64) -> Option<i128> + '_ {
        move |m, t| {
            if m == 1 {
                return Some(10_000);
            }
            let k = ((t - T0) / RES) as usize;
            Some(px[k.min(px.len() - 1)])
        }
    }

    fn fills(ev: &[Event]) -> std::vec::Vec<(u32, u32, i128, u64, bool)> {
        ev.iter()
            .filter_map(|e| match *e {
                Event::Filled {
                    order,
                    position,
                    price,
                    tick,
                    closing,
                    ..
                } => Some((order, position, price, tick, closing)),
                _ => None,
            })
            .collect()
    }

    fn entry(kind: fn(u32, Side, i128, i128) -> OrderKind, side: Side, px: i128) -> OrderKind {
        kind(0, side, 100_000, px)
    }

    fn limit(market: u32, side: Side, notional: i128, price: i128) -> OrderKind {
        OrderKind::Limit {
            market,
            side,
            notional,
            price,
        }
    }

    fn stop(market: u32, side: Side, notional: i128, price: i128) -> OrderKind {
        OrderKind::Stop {
            market,
            side,
            notional,
            price,
        }
    }

    fn brackets(position: u32, sl: Option<i128>, tp: Option<i128>) -> OrderKind {
        OrderKind::Brackets {
            position,
            stop_loss: sl,
            take_profit: tp,
        }
    }

    #[test]
    fn limit_entry_fills_at_its_price_once_reached() {
        const PX: &[i128] = &[100_000, 100_000, 99_000, 97_000, 99_000];
        let cfg = config();
        // Long: waits while above 98.0, then fills at exactly 98.0 although
        // the tick shows 97.0.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(limit, Side::Long, 98_000), T0)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(PX));
        assert_eq!(fills(&ev), [(1, 1, 98_000, T0 + 3 * RES, false)]);
        assert_eq!(acc.position(1).unwrap().entry, 98_000);
        // Short: fills at the first tick at or above its price.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(limit, Side::Short, 99_000), T0 + RES)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(PX));
        assert_eq!(fills(&ev), [(1, 1, 99_000, T0 + 2 * RES, false)]);
    }

    #[test]
    fn stop_entry_fills_at_the_price_after_the_one_that_reached_it() {
        const PX: &[i128] = &[100_000, 100_500, 102_000, 99_000, 97_000];
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(stop, Side::Long, 101_000), T0)
            .unwrap();
        acc.place(&cfg, entry(stop, Side::Short, 99_500), T0)
            .unwrap();
        let triggered = |order, price, k| Event::Triggered {
            order,
            price,
            tick: T0 + k * RES,
        };
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(ev, [triggered(1, 102_000, 2)]);
        let order = acc.order(1).unwrap();
        assert_eq!((order.triggered, order.active_from), (true, T0 + 3 * RES));
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(PX));
        assert_eq!(
            fills(&ev),
            [
                (1, 1, 99_000, T0 + 3 * RES, false),
                (2, 2, 97_000, T0 + 4 * RES, false)
            ]
        );
        assert_eq!(ev[1], triggered(2, 99_000, 3));
        assert_eq!(ev.len(), 3);
    }

    /// Until the next tick a triggered stop can be taken back, like any order.
    #[test]
    fn a_triggered_stop_can_be_cancelled_or_replaced() {
        const PX: &[i128] = &[100_000, 100_000, 94_000, 96_000, 96_000];
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(stop, Side::Short, 95_000), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert!(acc.order(1).unwrap().triggered);
        let gone = acc.cancel(&cfg, 1, T0 + 2 * RES + 1).unwrap();
        assert!(gone.is_some());
        assert_eq!(collect(&mut acc, &cfg, T0 + 4 * RES, path(PX)), []);

        // A stop loss at 95.0 is reached, and moved to 90.0 in time.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(100_000), T0).unwrap();
        acc.place(&cfg, brackets(1, Some(95_000), None), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert!(acc.order(2).unwrap().triggered);
        acc.place(&cfg, brackets(1, Some(90_000), None), T0 + 2 * RES + 1)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(PX));
        assert_eq!(
            ev,
            [Event::Cancelled {
                order: 2,
                reason: CancelReason::User,
                tick: T0 + 3 * RES
            }]
        );
        assert_eq!(acc.open_positions(), 1);
    }

    /// Without a price a triggered stop entry gives up like a market order. A
    /// stop loss never does.
    #[test]
    fn a_triggered_stop_waits_for_a_price() {
        let cfg = config();
        // Down to 94.0 at tick 2, then nothing until `back`.
        let px = |back: u64| {
            move |_m: u32, t: u64| match (t - T0) / RES {
                0 | 1 => Some(100_000),
                2 => Some(94_000),
                k => (k >= back).then_some(93_000),
            }
        };
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(stop, Side::Short, 95_000), T0)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 9 * RES, px(9));
        assert_eq!(
            ev.last(),
            Some(&Event::Cancelled {
                order: 1,
                reason: CancelReason::NoPrice,
                // Two more ticks than the one it would have filled at.
                tick: T0 + 5 * RES
            })
        );

        for (back, closed_at, price) in [
            (9, T0 + 9 * RES, 93_000),
            // A market that is gone: at its last price, a day after it.
            (u64::MAX, T0 + 2 * RES + STALE_SECS, 94_000),
        ] {
            let mut acc = Account::open(&cfg, T0).unwrap();
            acc.place(&cfg, open_long(100_000), T0).unwrap();
            acc.place(&cfg, brackets(1, Some(95_000), Some(110_000)), T0)
                .unwrap();
            let ev = collect(&mut acc, &cfg, T0 + 2 * STALE_SECS, px(back));
            assert_eq!(fills(&ev)[1..], [(2, 1, price, closed_at, true)]);
            assert_eq!(ev.len(), 3); // in, triggered, out
        }
    }

    #[test]
    fn take_profit_fills_at_once_and_a_stop_loss_at_the_next_price() {
        let cfg = config();
        // Brackets on the pending entry: they wait for the position.
        const UP: &[i128] = &[100_000, 100_000, 104_000, 112_000];
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(100_000), T0).unwrap();
        acc.place(&cfg, brackets(1, Some(95_000), Some(110_000)), T0)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 3 * RES, path(UP));
        assert_eq!(
            fills(&ev),
            [
                (1, 1, 100_000, T0 + RES, false),
                (2, 1, 110_000, T0 + 3 * RES, true)
            ]
        );
        assert_eq!(acc.open_positions(), 0);
        assert!(acc.orders.iter().all(Option::is_none));
        // Once the stop loss is reached the position closes at the price after
        // it, whatever that is, and the take profit counts no more.
        for next in [85_000, 93_000, 112_000] {
            let down = [100_000, 100_000, 96_000, 90_000, next];
            let mut acc = Account::open(&cfg, T0).unwrap();
            acc.place(&cfg, open_long(100_000), T0).unwrap();
            acc.place(&cfg, brackets(1, Some(95_000), Some(110_000)), T0)
                .unwrap();
            let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(&down));
            assert_eq!(fills(&ev)[1..], [(2, 1, next, T0 + 4 * RES, true)]);
        }
        // Short brackets mirror it.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(
            &cfg,
            OrderKind::Open {
                market: 0,
                side: Side::Short,
                notional: 100_000,
            },
            T0,
        )
        .unwrap();
        acc.place(&cfg, brackets(1, Some(103_000), Some(97_000)), T0)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 3 * RES, path(UP));
        assert_eq!(fills(&ev)[1..], [(2, 1, 112_000, T0 + 3 * RES, true)]);
    }

    #[test]
    fn brackets_are_replaced_and_dropped_with_their_position() {
        let cfg = config();
        const PX: &[i128] = &[100_000, 100_000, 99_000, 97_000, 97_000];
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(100_000), T0).unwrap();
        acc.place(&cfg, brackets(1, Some(95_000), None), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + RES, path(PX));
        // Tighter stop from tick 2 on; the old one goes at that tick.
        let (id, from) = acc
            .place(&cfg, brackets(1, Some(98_000), None), T0 + RES + 1)
            .unwrap();
        assert_eq!((id, from), (3, T0 + 2 * RES));
        let ev = collect(&mut acc, &cfg, T0 + 4 * RES, path(PX));
        assert_eq!(
            ev[0],
            Event::Cancelled {
                order: 2,
                reason: CancelReason::User,
                tick: T0 + 2 * RES
            }
        );
        assert_eq!(fills(&ev), [(3, 1, 97_000, T0 + 4 * RES, true)]);

        // A market close drops the position's brackets.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(100_000), T0).unwrap();
        acc.place(&cfg, brackets(1, Some(90_000), None), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + RES, path(PX));
        acc.place(&cfg, OrderKind::Close { position: 1 }, T0 + RES)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(fills(&ev), [(3, 1, 99_000, T0 + 2 * RES, true)]);
        assert!(ev.contains(&Event::Cancelled {
            order: 2,
            reason: CancelReason::PositionGone,
            tick: T0 + 2 * RES
        }));
        assert!(acc.orders.iter().all(Option::is_none));

        // Brackets of an entry that never fills go when the entry does.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, entry(limit, Side::Long, 50_000), T0)
            .unwrap();
        acc.place(&cfg, brackets(1, None, Some(120_000)), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + RES, path(PX));
        acc.cancel(&cfg, 1, T0 + RES).unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(
            ev,
            [
                Event::Cancelled {
                    order: 1,
                    reason: CancelReason::User,
                    tick: T0 + 2 * RES
                },
                Event::Cancelled {
                    order: 2,
                    reason: CancelReason::PositionGone,
                    tick: T0 + 2 * RES
                },
            ]
        );
    }

    #[test]
    fn conditional_orders_are_checked() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        let place = |acc: &mut Account, k| acc.place(&cfg, k, T0);
        assert_eq!(
            place(&mut acc, entry(limit, Side::Long, 0)),
            Err(EngineError::InvalidPrice)
        );
        assert_eq!(
            place(&mut acc, entry(stop, Side::Long, MAX_PRICE + 1)),
            Err(EngineError::InvalidPrice)
        );
        assert_eq!(
            place(&mut acc, brackets(1, None, None)),
            Err(EngineError::InvalidPrice)
        );
        assert_eq!(
            place(&mut acc, brackets(1, Some(90_000), None)),
            Err(EngineError::PositionNotFound)
        );
        place(&mut acc, open_long(100_000)).unwrap();
        assert_eq!(
            place(&mut acc, brackets(1, Some(110_000), Some(105_000))),
            Err(EngineError::BracketsCrossed)
        );
        // The stateless checks fail at once, even when the intent would queue.
        assert_eq!(
            acc.submit(
                &cfg,
                IntentKind::Place(brackets(1, None, None)),
                T0 + 9 * RES,
                T0 + 9 * RES
            ),
            Err(EngineError::InvalidPrice)
        );
        // Conditional entries take a position slot while pending.
        place(&mut acc, entry(limit, Side::Long, 1)).unwrap();
        place(&mut acc, entry(stop, Side::Long, MAX_PRICE)).unwrap();
        assert_eq!(
            place(&mut acc, entry(limit, Side::Short, MAX_PRICE)),
            Err(EngineError::SlotsFull)
        );
    }

    /// The largest notional in market 0 whose margin and fee fit into `free`.
    fn most(free: i128) -> i128 {
        let needs = |n: i128| required_margin(n, 5).unwrap() + fill_fee(n, 450).unwrap();
        let mut n = free * 5;
        while needs(n) > free {
            n -= 1;
        }
        n
    }

    /// What became of order `id`: filled (at which price) or cancelled.
    fn outcome(ev: &[Event], id: u32) -> Option<Result<i128, CancelReason>> {
        ev.iter().find_map(|e| match *e {
            Event::Filled {
                order,
                price,
                closing: false,
                ..
            } if order == id => Some(Ok(price)),
            Event::Cancelled { order, reason, .. } if order == id => Some(Err(reason)),
            _ => None,
        })
    }

    /// An entry that fits only at some prices is picked by the price it gets.
    #[test]
    fn whether_an_entry_fits_does_not_depend_on_the_price_it_gets() {
        let cfg = config();
        for price in [70_000, 98_500, 100_000, 101_500, 130_000] {
            let px = [100_000, 100_000, price];
            let last = |t: u64| px[((t - T0) / RES) as usize];
            // A position worth more or less at the new price; 799_550 is free
            // at the one before.
            let mut open = Account::open(&cfg, T0).unwrap();
            open.place(&cfg, open_long(1_000_000), T0).unwrap();
            collect(&mut open, &cfg, T0 + RES, |_, t| Some(last(t)));
            let full = most(1_000_000 - 450 - 200_000);
            for (kind, at) in [
                (open_long(full), price),
                // Reached at all of them, and filled at its own price.
                (limit(0, Side::Long, full, 140_000), 140_000),
            ] {
                let bigger = match kind {
                    OrderKind::Open { .. } => open_long(full + 1),
                    _ => limit(0, Side::Long, full + 1, 140_000),
                };
                let mut acc = open;
                acc.place(&cfg, kind, T0 + RES).unwrap();
                let ev = collect(&mut acc, &cfg, T0 + 2 * RES, |_, t| Some(last(t)));
                assert_eq!(outcome(&ev, 2), Some(Ok(at)), "at {price}");
                let mut acc = open;
                acc.place(&cfg, bigger, T0 + RES).unwrap();
                let ev = collect(&mut acc, &cfg, T0 + 2 * RES, |_, t| Some(last(t)));
                assert_eq!(outcome(&ev, 2), Some(Err(CancelReason::Margin)));
            }
        }
    }

    /// Otherwise a tiny limit in front of a large one would let that fill only
    /// at the prices the tiny one is not reached at.
    #[test]
    fn a_limit_entry_sets_its_margin_aside_whether_or_not_it_is_reached() {
        let cfg = config();
        let full = most(1_000_000);
        for (price, first) in [(99_200, None), (98_900, Some(Ok(99_000)))] {
            let px = [100_000, price];
            let run = |first: i128, second: i128| {
                let mut acc = Account::open(&cfg, T0).unwrap();
                for (notional, at) in [(first, 99_000), (second, 99_500)] {
                    acc.place(&cfg, limit(0, Side::Long, notional, at), T0)
                        .unwrap();
                }
                collect(&mut acc, &cfg, T0 + RES, path(&px))
            };
            let ev = run(10, full);
            assert_eq!(outcome(&ev, 1), first);
            assert_eq!(outcome(&ev, 2), Some(Err(CancelReason::Margin)));
            // Room for both.
            let ev = run(10, full / 2);
            assert_eq!(outcome(&ev, 1), first);
            assert_eq!(outcome(&ev, 2), Some(Ok(99_500)));
            // The first one does not fit itself, so it keeps nothing.
            let ev = run(full + 1, full);
            assert_eq!(outcome(&ev, 2), Some(Ok(99_500)));
        }
    }

    /// The margin of a position that closes at market is free at that tick. One
    /// that a take profit closes frees it for the next: which of the two
    /// happens is known before the price in the first case only.
    #[test]
    fn margin_freed_by_a_take_profit_counts_from_the_next_tick() {
        let cfg = config();
        const PX: &[i128] = &[100_000, 100_000, 102_000, 102_000];
        let mut open = Account::open(&cfg, T0).unwrap();
        open.place(&cfg, open_long(3_000_000), T0).unwrap();
        collect(&mut open, &cfg, T0 + RES, path(PX));
        let entry = |acc: &mut Account, at| {
            acc.place(&cfg, limit(0, Side::Long, 3_000_000, 103_000), at)
                .unwrap()
                .0
        };
        let mut acc = open;
        acc.place(&cfg, OrderKind::Close { position: 1 }, T0 + RES)
            .unwrap();
        let id = entry(&mut acc, T0 + RES);
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(outcome(&ev, id), Some(Ok(103_000)));

        let mut acc = open;
        acc.place(&cfg, brackets(1, None, Some(101_000)), T0 + RES)
            .unwrap();
        let id = entry(&mut acc, T0 + RES);
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(acc.open_positions(), 0);
        assert_eq!(outcome(&ev, id), Some(Err(CancelReason::Margin)));
        let id = entry(&mut acc, T0 + 2 * RES);
        let ev = collect(&mut acc, &cfg, T0 + 3 * RES, path(PX));
        assert_eq!(outcome(&ev, id), Some(Ok(103_000)));
    }

    /// Gains and losses past what a number can hold: the sum is the same in
    /// whatever order the positions are stored, which a caller can change.
    #[test]
    fn equity_does_not_depend_on_where_positions_are_stored() {
        let huge = |id, side| {
            Some(Position {
                id,
                market: 0,
                side,
                notional: MAX_NOTIONAL,
                entry: 1,
                mark: MAX_PRICE,
                marked_at: T0,
            })
        };
        let mut acc = Account::open(&config(), T0).unwrap();
        let (a, b) = (huge(1, Side::Long), huge(2, Side::Short));
        for order in [[a, b, a, b], [a, a, b, b], [b, b, a, a]] {
            acc.positions[..4].copy_from_slice(&order);
            assert_eq!(acc.equity(), Ok(1_000_000));
        }
    }

    /// Like a market order: before the limits, whatever its id, and in turn
    /// with the other market orders.
    #[test]
    fn a_triggered_stop_acts_with_the_market_orders() {
        let cfg = config();
        const PX: &[i128] = &[100_000, 101_000, 100_000];
        let full = most(1_000_000);
        // The limit was there first, but there is room for one of them only.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, limit(0, Side::Long, full, 100_000), T0)
            .unwrap();
        acc.place(&cfg, stop(0, Side::Long, full, 101_000), T0)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(outcome(&ev, 2), Some(Ok(100_000)));
        assert_eq!(outcome(&ev, 1), Some(Err(CancelReason::Margin)));

        // A stop loss that was reached makes room for a later market order.
        let mut acc = Account::open(&cfg, T0).unwrap();
        let short = OrderKind::Open {
            market: 0,
            side: Side::Short,
            notional: 3_000_000,
        };
        acc.place(&cfg, short, T0).unwrap();
        acc.place(&cfg, brackets(1, Some(101_000), None), T0)
            .unwrap();
        acc.place(&cfg, open_long(3_000_000), T0 + RES).unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 2 * RES, path(PX));
        assert_eq!(fills(&ev)[1], (2, 1, 100_000, T0 + 2 * RES, true));
        assert_eq!(outcome(&ev, 3), Some(Ok(100_000)));
    }

    /// One market without prices must not switch the loss limits off.
    #[test]
    fn a_market_without_prices_does_not_switch_the_loss_limits_off() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(4_000_000), T0).unwrap();
        let dust = OrderKind::Open {
            market: 1,
            side: Side::Long,
            notional: 1,
        };
        acc.place(&cfg, dust, T0).unwrap();
        // From tick 2 on market 0 is 10 % down (equity 598_199, floor 980_000)
        // and market 1 has no price.
        let px = |m: u32, t: u64| {
            if t < T0 + 2 * RES {
                flat(m, t)
            } else {
                (m == 0).then_some(90_000)
            }
        };
        collect(&mut acc, &cfg, T0 + 40 * RES, px);
        assert_eq!(
            acc.status,
            Status::Halted,
            "{} positions open",
            acc.open_positions()
        );
    }

    /// A market that never has a price again: a close waits and is cancelled
    /// while the feed may only be late, and works at the last price after that.
    #[test]
    fn a_position_in_a_market_that_is_gone_can_be_closed() {
        let cfg = config();
        let mut acc = Account::open(&cfg, T0).unwrap();
        let short = OrderKind::Open {
            market: 1,
            side: Side::Short,
            notional: 100_000,
        };
        acc.place(&cfg, short, T0).unwrap();
        let last = T0 + 5 * RES;
        let gone = |m: u32, t: u64| match m {
            0 => flat(m, t),
            _ => (t <= last).then_some(10_000 - ((t - T0) / RES) as i128 * 10),
        };
        collect(&mut acc, &cfg, last + 3 * RES, gone);
        let close = OrderKind::Close { position: 1 };
        acc.place(&cfg, close, last + 3 * RES).unwrap();
        let ev = collect(&mut acc, &cfg, last + STALE_SECS - 2 * RES, gone);
        assert_eq!(ev.len(), 4);
        assert!(matches!(
            ev[3],
            Event::Cancelled {
                order: 2,
                reason: CancelReason::NoPrice,
                ..
            }
        ));
        // Other markets go on, with this position at its last price.
        // (in at 9_990, last seen at 9_950).
        assert_eq!(acc.equity().unwrap(), 1_000_000 - 45 + 400);
        acc.place(&cfg, open_long(1_000), last + STALE_SECS - 2 * RES)
            .unwrap();
        // A day after the last price.
        acc.place(&cfg, close, last + STALE_SECS - RES).unwrap();
        let ev = collect(&mut acc, &cfg, last + STALE_SECS, gone);
        assert_eq!(
            fills(&ev),
            [
                (3, 3, 100_000, last + STALE_SECS - RES, false),
                (4, 1, 9_950, last + STALE_SECS, true)
            ]
        );
        assert_eq!(acc.status, Status::Active);
    }

    /// An account nobody uses expires: positions close, orders go, and nothing
    /// can be placed any more.
    #[test]
    fn an_idle_account_expires() {
        let mut cfg = config();
        cfg.idle_secs = 20 * RES + 5;
        // Flat: the long way is skipped, the tick at which it expires is not.
        let mut acc = Account::open(&cfg, T0 + 3).unwrap();
        assert_eq!(acc.expires_at(&cfg), T0 + 20 * RES + 8);
        assert!(collect(&mut acc, &cfg, T0 + 20 * RES, flat).is_empty());
        assert_eq!(acc.status, Status::Active);
        let equity = 1_000_000;
        let tick = T0 + 21 * RES;
        let expired = [Event::Expired { tick, equity }];
        assert_eq!(collect(&mut acc, &cfg, T0 + 900 * RES, flat), expired);
        assert_eq!((acc.status, acc.cursor), (Status::Expired, T0 + 900 * RES));
        assert_eq!(
            acc.place(&cfg, open_long(1), T0 + 900 * RES),
            Err(EngineError::NotActive)
        );

        // With a position and orders; its last intent is the cancel.
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(100_000), T0).unwrap();
        acc.place(&cfg, brackets(1, Some(90_000), None), T0)
            .unwrap();
        acc.place(&cfg, entry(limit, Side::Long, 50_000), T0)
            .unwrap();
        collect(&mut acc, &cfg, T0 + 10 * RES, flat);
        acc.cancel(&cfg, 3, T0 + 10 * RES).unwrap();
        acc.place(&cfg, entry(limit, Side::Long, 60_000), T0 + 10 * RES)
            .unwrap();
        let ev = collect(&mut acc, &cfg, T0 + 30 * RES, flat);
        assert_eq!((ev.len(), acc.status), (1, Status::Active));
        let tick = T0 + 31 * RES;
        let up = |m, t| flat(m, t).map(|p| if t == tick { p + p / 10 } else { p });
        let ev = collect(&mut acc, &cfg, T0 + 40 * RES, up);
        assert_eq!(
            ev[0],
            Event::Expired {
                tick,
                equity: 1_000_000 - 45 + 10_000
            }
        );
        assert_eq!(fills(&ev), [(0, 1, 110_000, tick, true)]);
        let cancelled = |order| Event::Cancelled {
            order,
            reason: CancelReason::Expired,
            tick,
        };
        assert_eq!(ev[2..], [cancelled(2), cancelled(4)]);
        assert_eq!(
            (acc.status, acc.balance),
            (Status::Expired, 1_000_000 - 90 + 10_000)
        );
    }

    /// The loss limits hold to the end: an account that breaks one at the tick
    /// at which it would expire has failed.
    #[test]
    fn a_breach_at_the_last_tick_is_a_breach() {
        let mut cfg = config();
        cfg.idle_secs = 5 * RES;
        let mut acc = Account::open(&cfg, T0).unwrap();
        acc.place(&cfg, open_long(1_000_000), T0).unwrap();
        let tick = T0 + 5 * RES;
        let crash = |m, t| flat(m, t).map(|p| if t >= tick { p / 2 } else { p });
        let ev = collect(&mut acc, &cfg, T0 + 9 * RES, crash);
        assert!(matches!(
            ev[1],
            Event::Halted {
                breach: Breach::Trailing,
                ..
            }
        ));
        assert_eq!((acc.status, acc.open_positions()), (Status::Halted, 0));
    }

    /// An intent made too late is refused, whoever advanced the account and
    /// when; one made in time counts even if it waits in the queue, and one
    /// that fails does not.
    #[test]
    fn only_accepted_intents_made_in_time_keep_an_account_alive() {
        let mut cfg = config();
        cfg.idle_secs = 10 * RES;
        let open = IntentKind::Place(open_long(1_000));
        let nothing = IntentKind::Cancel(9);
        let late = T0 + 10 * RES;
        // Prices are final three ticks late: the account has not expired yet,
        // but its time is up.
        let mut acc = Account::open(&cfg, T0).unwrap();
        collect(&mut acc, &cfg, late - 3 * RES, flat);
        assert_eq!(
            acc.submit(&cfg, open, late, late - 3 * RES),
            Err(EngineError::Expired)
        );
        assert!(acc.submit(&cfg, open, late - 1, late - 3 * RES).is_ok());
        assert_eq!(acc.touched_at, late - 1);

        // The same from the queue of an account nobody has advanced.
        let run = |intents: &[(IntentKind, u64)]| {
            let mut acc = Account::open(&cfg, T0).unwrap();
            for (kind, at) in intents {
                let queued = acc.submit(&cfg, *kind, *at, *at).unwrap();
                assert!(matches!(queued, Submitted::Queued { .. }));
            }
            let ev = collect(&mut acc, &cfg, T0 + 15 * RES, flat);
            (acc.status, ev)
        };
        assert_eq!(run(&[(open, late - 1)]).0, Status::Active);
        // A cancel of nothing is no sign of life.
        let (status, ev) = run(&[(nothing, late - 1)]);
        assert_eq!(status, Status::Expired);
        assert!(matches!(
            ev[0],
            Event::Rejected {
                error: EngineError::OrderNotFound,
                ..
            }
        ));
        let (status, ev) = run(&[(open, late)]);
        assert_eq!(status, Status::Expired);
        assert!(matches!(ev[0], Event::Expired { .. }));
        assert!(matches!(
            ev[1],
            Event::Rejected {
                error: EngineError::NotActive,
                ..
            }
        ));
    }
}
