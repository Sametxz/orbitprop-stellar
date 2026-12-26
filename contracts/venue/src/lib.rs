//! Venue: the product-agnostic trading core.
//!
//! Owns accounts, orders, the tick cursor and positions. Every rule lives in
//! `ordeal-core`; this contract stores state, reads prices from a SEP-40 style
//! oracle and publishes events. It has no admin, no upgrade path and never
//! calls programs.
//!
//! - `open_account`: a manager (a program) opens an account for an owner with
//!   its risk limits as data. Each manager's accounts are numbered in a row of
//!   their own (`opened`), so nobody else's change the number of its next one.
//! - `place` / `cancel`: the trader's intents: market, limit and stop entries,
//!   closes and brackets (stop loss / take profit). Each first advances the account
//!   (settle-on-touch, bounded). If the account then stands at the last final
//!   tick the intent is applied at once; otherwise it is queued and applied
//!   by a later advance at exactly that point. Either way the result is the
//!   same, and intents take effect from the next tick.
//! - `set_delegate`: the owner lets another key place and cancel orders on
//!   one account until a ledger (one-click trading, agents). A delegate can
//!   never move money and cannot change delegation.
//! - `advance`: anyone may move an account's cursor forward. Callers choose
//!   only when work happens, never its outcome. `advance_many` does the same
//!   for several accounts in one call, sharing one tick and event budget.
//! - `view`: the account as of now, computed in memory without writing.
//!   `summary` is the same, reduced to the numbers a manager decides on.
//!
//! **Signatures.** Whoever opens an account names its price source, and that is
//! a contract like any other: called while a signature is being used, it could
//! ask for more under the same one, such as moving the signer's tokens. So
//! every function that takes a signature asks for it after its last call to a
//! price source, and the signature covers this one call and nothing else.
//!
//! **Finality.** A tick `t` is processed only once `t + finality_lag <= now`,
//! where `finality_lag` is how long the account's oracle takes to publish a
//! tick (set by the manager at opening; 0 for the demo oracle). Processing a
//! tick before its price is published would record a gap and skip it for good,
//! making outcomes depend on call timing. Every path that processes ticks goes
//! through `run`, which applies this bound.

#![no_std]

use ordeal_core::engine::{
    self, Account, CancelReason as CoreCancel, Config, EngineError, Event as CoreEvent, Intent,
    IntentKind, OrderKind, Status as CoreStatus, Submitted, MAX_EVENTS_PER_TICK, MAX_INTENTS,
    MAX_MARKETS, MAX_ORDERS, MAX_POSITIONS,
};
use ordeal_core::pnl::Side as CoreSide;
use ordeal_core::risk::{Breach as CoreBreach, RiskParams, RiskState};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Env, Symbol, Vec,
};

/// Most ticks one call processes one by one (idle stretches are free).
/// Set from the release-WASM CPU test: a full call stays under a quarter of
/// the 400M-instruction transaction limit.
pub const MAX_TICKS: u32 = 128;
/// Most accounts one `advance_many` call takes.
pub const MAX_BATCH: u32 = 8;
/// Event budget per call (the network allows ~16 KiB of events per tx).
pub const MAX_EVENTS: u32 = 64;
/// Events left for the intent of a trader call after advancing.
const INTENT_EVENTS: u32 = 2;
/// Prices fetched per oracle call.
const RANGE_CHUNK: u32 = 32;
/// Largest accepted finality lag (one day).
pub const MAX_FINALITY_LAG: u64 = 86_400;
/// Longest delegation, in ledgers (about 30 days).
pub const MAX_DELEGATE_LEDGERS: u32 = 30 * DAY_LEDGERS;
/// Account numbers each manager has to itself: the first one's accounts are
/// 1, 2, ...; the second one's 1000000001, 1000000002, ...
pub const IDS_PER_MANAGER: u64 = 1_000_000_000;

// ---- Oracle interface (SEP-40 shape; `prices_range` is the demo extension) ----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait PriceOracle {
    fn resolution(env: Env) -> u32;
    /// Latest tick the oracle has published (SEP-40). Ticks after it are never
    /// processed, so a late publication delays an account but cannot leave a gap.
    fn last_timestamp(env: Env) -> u64;
    fn prices_range(env: Env, asset: Asset, from: u64, n: u32) -> Vec<Option<PriceData>>;
}

// ---- Types ----

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Side {
    Long = 0,
    Short = 1,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Active = 0,
    /// A loss limit was broken.
    Halted = 1,
    /// Its trader did nothing for `idle_secs`.
    Expired = 2,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum CancelReason {
    User = 0,
    NoPrice = 1,
    Margin = 2,
    Halt = 3,
    /// The position the order belonged to was closed.
    PositionGone = 4,
    /// The account expired.
    Expired = 5,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Breach {
    Trailing = 0,
    Daily = 1,
}

/// One tradable market of an account.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketSpec {
    pub asset: Asset,
    pub leverage: u32,
}

/// Risk limits and costs of an account, given as data by its manager.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Limits {
    /// Starting balance.
    pub start: i128,
    pub daily_bps: u32,
    pub trail_bps: u32,
    pub fee_ppm: u32,
    pub max_positions: u32,
    pub max_fill_delay_ticks: u32,
    /// Seconds after its trader's last accepted intent at which the account
    /// expires; 0 for never.
    pub idle_secs: u64,
}

/// Fixed facts about an account.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountInfo {
    pub manager: Address,
    pub owner: Address,
    pub oracle: Address,
    /// Seconds per tick, read from the oracle at opening.
    pub resolution: u64,
    /// Seconds after a tick before its price counts as final.
    pub finality_lag: u64,
    pub markets: Vec<MarketSpec>,
    pub limits: Limits,
    pub opened_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenReq {
    pub market: u32,
    pub side: Side,
    pub notional: i128,
}

/// An entry that waits for a price.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PricedReq {
    pub market: u32,
    pub side: Side,
    pub notional: i128,
    pub price: i128,
}

/// Stop loss and take profit of a position, or of the position the pending
/// entry with this id will open. At least one is set.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BracketsReq {
    pub position: u32,
    pub stop_loss: Option<i128>,
    pub take_profit: Option<i128>,
}

/// An order request.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OrderReq {
    /// Open a position at market.
    Open(OpenReq),
    /// Close the position with this id at market.
    Close(u32),
    /// Open once the price is at `price` or better; fills at exactly `price`.
    Limit(PricedReq),
    /// Open at market once the price reaches `price`: fills at the next tick's
    /// price, not at the one that reached it.
    Stop(PricedReq),
    /// Set a position's stop loss (once reached, the position closes at the
    /// next tick's price) and take profit (fills at its price), replacing
    /// earlier brackets from the next tick on. Cancel the order to remove them.
    Brackets(BracketsReq),
}

/// A key that may place and cancel orders on an account.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Delegate {
    pub key: Address,
    /// Last ledger sequence at which the key may act.
    pub until_ledger: u32,
}

/// A trader intent: an order or the cancel of one.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IntentReq {
    Place(OrderReq),
    Cancel(u32),
}

/// An intent waiting for the account to reach `valid_at`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IntentData {
    /// Ledger time the intent was made.
    pub at: u64,
    /// Ticks up to this time were final when it was made.
    pub valid_at: u64,
    pub req: IntentReq,
}

/// What `place` did.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Placement {
    /// The order id; 0 while queued (see `order_placed` for the id).
    pub order: u32,
    /// First tick at which the order can fill.
    pub active_from: u64,
    pub queued: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderData {
    pub id: u32,
    pub req: OrderReq,
    pub active_from: u64,
    /// `u64::MAX` unless a cancel is pending.
    pub cancel_from: u64,
    /// A price has reached this stop entry, or the stop loss of these
    /// brackets: it fills at its market's next price from `active_from` on.
    pub triggered: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PositionData {
    pub id: u32,
    pub market: u32,
    pub side: Side,
    pub notional: i128,
    pub entry: i128,
    /// The last price its market had up to the cursor, and that price's tick.
    pub mark: i128,
    pub marked_at: u64,
}

/// Mutable account state. Positions and orders are in id order.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountState {
    pub status: Status,
    pub balance: i128,
    pub hwm: i128,
    pub floor: i128,
    pub day_index: u64,
    pub sod: i128,
    /// Last processed tick.
    pub cursor: u64,
    pub next_id: u32,
    pub positions: Vec<PositionData>,
    pub orders: Vec<OrderData>,
    /// Intents waiting for the cursor, oldest first.
    pub intents: Vec<IntentData>,
    /// Ledger time of the last accepted intent, or of the opening.
    pub touched_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdvanceReport {
    pub ticks: u32,
    pub fills: u32,
    /// The account's status after the call.
    pub status: Status,
    /// More ticks remain before `until`; call again.
    pub more: bool,
    pub cursor: u64,
}

/// The accounts one manager has opened: `count` of them, numbered from
/// `first` without gaps.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Opened {
    pub first: u64,
    pub count: u64,
}

/// An account as of `as_of`, computed in memory.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountView {
    pub state: AccountState,
    /// Equity at the cursor, with every position at its mark.
    pub equity: i128,
    pub used_margin: i128,
    /// False if the cursor could not reach the last final tick in one call, or
    /// the price source does not say which that is.
    pub settled: bool,
    pub as_of: u64,
    /// Ticks up to this time are final: `as_of - finality_lag`, or the last one
    /// the price source has published; 0 if it does not say.
    pub final_until: u64,
}

/// An account as of now in a few numbers: what a manager needs to decide on
/// it without copying the whole state. Computed in memory, like `view`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountSummary {
    pub status: Status,
    pub balance: i128,
    /// Equity at the cursor, with every position at its mark.
    pub equity: i128,
    pub hwm: i128,
    pub floor: i128,
    /// Balance at the start of the current risk day.
    pub sod: i128,
    pub positions: u32,
    pub orders: u32,
    /// Intents waiting for the cursor.
    pub intents: u32,
    pub cursor: u64,
    /// False if the cursor could not reach the last final tick in one call, or
    /// the price source does not say which that is.
    pub settled: bool,
    /// When the account expires if its trader does nothing until then;
    /// `u64::MAX` if it does not.
    pub expires_at: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidConfig = 1,
    AccountNotFound = 2,
    NotOwner = 3,
    NotActive = 4,
    UnknownMarket = 5,
    InvalidAmount = 6,
    TooManyOrders = 7,
    SlotsFull = 8,
    PositionNotFound = 9,
    ClosePending = 10,
    OrderNotFound = 11,
    CancelPending = 12,
    /// No longer returned: intents made while the account is behind are queued.
    NotSettled = 13,
    Math = 14,
    /// Too many intents are waiting; call `advance` first.
    QueueFull = 15,
    /// A limit, stop or bracket price out of range, or brackets with neither side.
    InvalidPrice = 16,
    /// A stop loss on the wrong side of the take profit.
    BracketsCrossed = 17,
    /// A delegation that ends in the past or too far ahead, or names the owner.
    BadDelegate = 18,
    /// More than `MAX_BATCH` accounts in one `advance_many` call.
    BatchTooLarge = 19,
    /// The trader did nothing for too long; the account has expired.
    Expired = 20,
}

impl From<EngineError> for Error {
    fn from(e: EngineError) -> Self {
        match e {
            EngineError::Math(_) => Error::Math,
            EngineError::InvalidConfig => Error::InvalidConfig,
            EngineError::NotActive => Error::NotActive,
            EngineError::UnknownMarket => Error::UnknownMarket,
            EngineError::InvalidAmount => Error::InvalidAmount,
            EngineError::TooManyOrders => Error::TooManyOrders,
            EngineError::SlotsFull => Error::SlotsFull,
            EngineError::PositionNotFound => Error::PositionNotFound,
            EngineError::ClosePending => Error::ClosePending,
            EngineError::OrderNotFound => Error::OrderNotFound,
            EngineError::CancelPending => Error::CancelPending,
            EngineError::QueueFull => Error::QueueFull,
            EngineError::InvalidPrice => Error::InvalidPrice,
            EngineError::BracketsCrossed => Error::BracketsCrossed,
            EngineError::Expired => Error::Expired,
        }
    }
}

// ---- Events ----

#[contractevent(topics = ["account_opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountOpened {
    #[topic]
    pub account: u64,
    pub manager: Address,
    pub owner: Address,
}

#[contractevent(topics = ["order_placed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderPlaced {
    #[topic]
    pub account: u64,
    pub order: u32,
    pub req: OrderReq,
    pub active_from: u64,
}

/// An intent was made while the account was behind; a later advance applies it.
#[contractevent(topics = ["intent_queued"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IntentQueued {
    #[topic]
    pub account: u64,
    pub req: IntentReq,
    pub at: u64,
    /// For an order: the first tick at which it can fill.
    pub active_from: u64,
}

/// A queued intent failed its checks when applied; nothing changed.
#[contractevent(topics = ["intent_rejected"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IntentRejected {
    #[topic]
    pub account: u64,
    pub at: u64,
    /// A venue `Error` code.
    pub error: u32,
}

#[contractevent(topics = ["order_filled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderFilled {
    #[topic]
    pub account: u64,
    /// 0 when the position closed because the account halted or expired.
    pub order: u32,
    pub position: u32,
    pub market: u32,
    pub side: Side,
    pub notional: i128,
    pub price: i128,
    pub tick: u64,
    pub fee: i128,
    pub realized: i128,
    pub closing: bool,
}

#[contractevent(topics = ["order_cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderCancelled {
    #[topic]
    pub account: u64,
    pub order: u32,
    pub reason: CancelReason,
    pub tick: u64,
}

/// The trader's cancel of an order was accepted: the order does nothing from
/// tick `cancel_from` on. `order_cancelled` follows when that tick is
/// processed, unless something else ends the order first.
#[contractevent(topics = ["cancel_accepted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CancelAccepted {
    #[topic]
    pub account: u64,
    pub order: u32,
    pub cancel_from: u64,
}

/// A price reached a stop entry or a stop loss: it fills at the next one.
#[contractevent(topics = ["order_triggered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderTriggered {
    #[topic]
    pub account: u64,
    pub order: u32,
    pub price: i128,
    pub tick: u64,
}

#[contractevent(topics = ["account_halted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountHalted {
    #[topic]
    pub account: u64,
    pub tick: u64,
    pub equity: i128,
    pub breach: Breach,
}

#[contractevent(topics = ["account_expired"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountExpired {
    #[topic]
    pub account: u64,
    pub tick: u64,
    pub equity: i128,
}

#[contractevent(topics = ["delegate_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DelegateSet {
    #[topic]
    pub account: u64,
    pub key: Address,
    pub until_ledger: u32,
}

#[contractevent(topics = ["delegate_revoked"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DelegateRevoked {
    #[topic]
    pub account: u64,
}

#[contractevent(topics = ["tick_gap"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TickGap {
    #[topic]
    pub account: u64,
    pub market: u32,
    pub tick: u64,
}

// ---- Storage ----

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// How many managers have opened accounts.
    Managers,
    /// What one of them has opened.
    Manager(Address),
    Info(u64),
    State(u64),
    Delegate(u64),
}

#[contract]
pub struct Venue;

#[contractimpl]
impl Venue {
    /// Open an account. The manager (usually a program contract) authorises it.
    pub fn open_account(
        env: Env,
        manager: Address,
        owner: Address,
        oracle: Address,
        markets: Vec<MarketSpec>,
        limits: Limits,
        finality_lag: u64,
    ) -> Result<u64, Error> {
        if markets.is_empty()
            || markets.len() as usize > MAX_MARKETS
            || finality_lag > MAX_FINALITY_LAG
        {
            return Err(Error::InvalidConfig);
        }
        let resolution = u64::from(OracleClient::new(&env, &oracle).resolution());
        let now = env.ledger().timestamp();
        let info = AccountInfo {
            manager: manager.clone(),
            owner: owner.clone(),
            oracle,
            resolution,
            finality_lag,
            markets,
            limits,
            opened_at: now,
        };
        let config = config_of(&info)?;
        let account = Account::open(&config, now)?;
        // Asked for only now: see "Signatures" above.
        manager.require_auth();

        let id = next_id(&env, &manager)?;
        extend_instance(&env);
        save_info(&env, id, &info);
        save_state(&env, id, &account);
        AccountOpened {
            account: id,
            manager,
            owner,
        }
        .publish(&env);
        Ok(id)
    }

    /// Place an order as the owner or its delegate. It is checked against the
    /// account as of the last final tick; if the account is not there yet the
    /// order is queued.
    pub fn place(
        env: Env,
        caller: Address,
        account: u64,
        req: OrderReq,
    ) -> Result<Placement, Error> {
        let kind = IntentKind::Place(order_kind(&req));
        let placement = match touch(&env, &caller, account, kind, IntentReq::Place(req.clone()))? {
            Submitted::Placed { order, active_from } => {
                OrderPlaced {
                    account,
                    order,
                    req,
                    active_from,
                }
                .publish(&env);
                Placement {
                    order,
                    active_from,
                    queued: false,
                }
            }
            Submitted::Queued { active_from } => Placement {
                order: 0,
                active_from,
                queued: true,
            },
            Submitted::Cancelled { .. } => return Err(Error::Math),
        };
        Ok(placement)
    }

    /// Cancel an order from the next tick on, as the owner or its delegate.
    /// Returns true if queued.
    pub fn cancel(env: Env, caller: Address, account: u64, order: u32) -> Result<bool, Error> {
        let kind = IntentKind::Cancel(order);
        match touch(&env, &caller, account, kind, IntentReq::Cancel(order))? {
            Submitted::Cancelled {
                cancel_from,
                removed,
            } => {
                CancelAccepted {
                    account,
                    order,
                    cancel_from,
                }
                .publish(&env);
                if let Some(e) = removed {
                    publish(&env, account, e);
                }
                Ok(false)
            }
            Submitted::Queued { .. } => Ok(true),
            Submitted::Placed { .. } => Err(Error::Math),
        }
    }

    /// Let `key` place and cancel orders on the account up to ledger
    /// `until_ledger`. Replaces an earlier delegate. Only the owner.
    pub fn set_delegate(
        env: Env,
        owner: Address,
        account: u64,
        key: Address,
        until_ledger: u32,
    ) -> Result<(), Error> {
        let info = load_info(&env, account)?;
        if owner != info.owner {
            return Err(Error::NotOwner);
        }
        owner.require_auth();
        let now = env.ledger().sequence();
        let latest = now.saturating_add(MAX_DELEGATE_LEDGERS);
        if key == owner || until_ledger <= now || until_ledger > latest {
            return Err(Error::BadDelegate);
        }
        let key_ = DataKey::Delegate(account);
        let d = Delegate {
            key: key.clone(),
            until_ledger,
        };
        env.storage().persistent().set(&key_, &d);
        let live = (until_ledger - now).min(env.storage().max_ttl());
        env.storage().persistent().extend_ttl(&key_, live, live);
        DelegateSet {
            account,
            key,
            until_ledger,
        }
        .publish(&env);
        Ok(())
    }

    /// Remove the account's delegate. Only the owner.
    pub fn revoke_delegate(env: Env, owner: Address, account: u64) -> Result<(), Error> {
        let info = load_info(&env, account)?;
        if owner != info.owner {
            return Err(Error::NotOwner);
        }
        owner.require_auth();
        env.storage()
            .persistent()
            .remove(&DataKey::Delegate(account));
        DelegateRevoked { account }.publish(&env);
        Ok(())
    }

    /// The account's delegate while it may still act.
    pub fn delegate(env: Env, account: u64) -> Option<Delegate> {
        live_delegate(&env, account)
    }

    /// Process final ticks up to `min(until, now - finality_lag)`. Anyone may call it.
    pub fn advance(env: Env, account: u64, until: u64) -> Result<AdvanceReport, Error> {
        let (report, _) = advance_one(&env, account, until, Budget::full())?;
        Ok(report)
    }

    /// `advance` for several accounts in one call. They share one call's
    /// budget of ticks and events; each account reached adds its own reads
    /// and writes (see the release-WASM budget tests).
    /// Returns a report per account in order, stopping early once what is left
    /// of the budget would not do for any tick: accounts without a report are
    /// left for a later call.
    pub fn advance_many(
        env: Env,
        accounts: Vec<u64>,
        until: u64,
    ) -> Result<Vec<AdvanceReport>, Error> {
        if accounts.len() > MAX_BATCH {
            return Err(Error::BatchTooLarge);
        }
        let mut budget = Budget::full();
        let mut out = Vec::new(&env);
        for account in accounts.iter() {
            if budget.ticks == 0 || budget.events < MAX_EVENTS_PER_TICK {
                break;
            }
            let (report, used) = advance_one(&env, account, until, budget)?;
            budget = budget.minus(&used);
            out.push_back(report);
        }
        Ok(out)
    }

    /// The accounts `manager` has opened; `None` if it has opened none.
    pub fn opened(env: Env, manager: Address) -> Option<Opened> {
        env.storage().persistent().get(&DataKey::Manager(manager))
    }

    /// The account as of now, advanced in memory. Writes nothing.
    pub fn view(env: Env, account: u64) -> Result<AccountView, Error> {
        let (info, config, acc, settled) = current(&env, account)?;
        Ok(AccountView {
            state: state_of(&env, &acc),
            equity: acc.equity()?,
            used_margin: acc.used_margin(&config)?,
            settled,
            as_of: env.ledger().timestamp(),
            final_until: final_until(&env, &info).unwrap_or(0),
        })
    }

    /// `view` reduced to a few numbers. Writes nothing.
    pub fn summary(env: Env, account: u64) -> Result<AccountSummary, Error> {
        let (_, config, acc, settled) = current(&env, account)?;
        Ok(AccountSummary {
            status: acc.status.into(),
            balance: acc.balance,
            equity: acc.equity()?,
            hwm: acc.risk.hwm,
            floor: acc.risk.floor,
            sod: acc.risk.sod,
            positions: acc.open_positions() as u32,
            orders: acc.orders.iter().flatten().count() as u32,
            intents: acc.intents.iter().flatten().count() as u32,
            cursor: acc.cursor,
            settled,
            expires_at: acc.expires_at(&config),
        })
    }

    pub fn info(env: Env, account: u64) -> Result<AccountInfo, Error> {
        load_info(&env, account)
    }

    /// Stored state, without advancing.
    pub fn state(env: Env, account: u64) -> Result<AccountState, Error> {
        let acc = load_state(&env, account)?;
        Ok(state_of(&env, &acc))
    }
}

// ---- Helpers ----

/// Whether `caller` may trade on the account: the owner, or its delegate
/// while it may act. Says nothing about a signature.
fn may_trade(env: &Env, account: u64, info: &AccountInfo, caller: &Address) -> bool {
    *caller == info.owner || live_delegate(env, account).is_some_and(|d| d.key == *caller)
}

fn live_delegate(env: &Env, account: u64) -> Option<Delegate> {
    let d: Delegate = env
        .storage()
        .persistent()
        .get(&DataKey::Delegate(account))?;
    (env.ledger().sequence() <= d.until_ledger).then_some(d)
}

/// The account advanced in memory as far as one call allows, and whether it is
/// known to have reached the last final tick.
fn current(env: &Env, account: u64) -> Result<(AccountInfo, Config, Account, bool), Error> {
    let info = load_info(env, account)?;
    let config = config_of(&info)?;
    let mut acc = load_state(env, account)?;
    let now = env.ledger().timestamp();
    let (report, known) = run(
        env,
        account,
        &info,
        &config,
        &mut acc,
        now,
        Budget::full(),
        false,
    )?;
    Ok((info, config, acc, known && !report.more))
}

/// Ticks and events one call may still spend.
#[derive(Clone, Copy)]
struct Budget {
    ticks: u32,
    events: u32,
}

impl Budget {
    /// One call's budget; events leave room for a trader call's own intent.
    fn full() -> Self {
        Budget {
            ticks: MAX_TICKS,
            events: MAX_EVENTS - INTENT_EVENTS,
        }
    }

    fn minus(self, used: &engine::Report) -> Self {
        Budget {
            ticks: self.ticks.saturating_sub(used.ticks),
            events: self.events.saturating_sub(used.events),
        }
    }
}

/// Advance one account within `budget` and save it.
fn advance_one(
    env: &Env,
    account: u64,
    until: u64,
    budget: Budget,
) -> Result<(AdvanceReport, engine::Report), Error> {
    let info = load_info(env, account)?;
    let config = config_of(&info)?;
    let mut acc = load_state(env, account)?;
    let (report, _) = run(env, account, &info, &config, &mut acc, until, budget, true)?;
    save_state(env, account, &acc);
    Ok((
        AdvanceReport {
            ticks: report.ticks,
            fills: report.fills,
            status: acc.status.into(),
            more: report.more,
            cursor: acc.cursor,
        },
        report,
    ))
}

/// `now - finality_lag`: what a trader acting now could have seen. Intents
/// are timed by this, not by how far the oracle has published, so a late
/// oracle only queues them.
fn final_by_lag(env: &Env, info: &AccountInfo) -> u64 {
    env.ledger().timestamp().saturating_sub(info.finality_lag)
}

/// Latest time whose ticks are final: `now - finality_lag`, and never past
/// the last tick the oracle has published. `None` if the oracle does not say
/// how far that is: it can fail, and so can any call made deep enough in
/// somebody's stack of contracts.
fn final_until(env: &Env, info: &AccountInfo) -> Option<u64> {
    let published = OracleClient::new(env, &info.oracle)
        .try_last_timestamp()
        .ok()?
        .ok()?;
    Some(final_by_lag(env, info).min(published))
}

/// Advance to `min(until, final_until)`, publishing events when `publish_events` is set.
/// The only place ticks are processed. Also returns whether the oracle said
/// how far it has published: if not, no tick is processed rather than one it
/// might still publish.
#[allow(clippy::too_many_arguments)]
fn run(
    env: &Env,
    account: u64,
    info: &AccountInfo,
    config: &Config,
    acc: &mut Account,
    until: u64,
    budget: Budget,
    publish_events: bool,
) -> Result<(engine::Report, bool), Error> {
    let last = final_until(env, info);
    let until = until.min(last.unwrap_or(0));
    let mut prices = Prices::new(env, info, until);
    let report = acc.advance(
        config,
        until,
        budget.ticks,
        budget.events,
        |m, t| prices.get(m, t),
        |e| {
            if publish_events {
                publish(env, account, e)
            }
        },
    )?;
    Ok((report, last.is_some()))
}

/// Settle-on-touch for a trader intent: advance as far as one call allows,
/// then submit the intent as of the last final tick, ask for the caller's
/// signature and save the state.
fn touch(
    env: &Env,
    caller: &Address,
    account: u64,
    kind: IntentKind,
    req: IntentReq,
) -> Result<Submitted, Error> {
    let info = load_info(env, account)?;
    if !may_trade(env, account, &info, caller) {
        return Err(Error::NotOwner);
    }
    let config = config_of(&info)?;
    let mut acc = load_state(env, account)?;
    let now = env.ledger().timestamp();
    let valid_at = final_by_lag(env, &info);
    run(
        env,
        account,
        &info,
        &config,
        &mut acc,
        now,
        Budget::full(),
        true,
    )?;
    let submitted = acc.submit(&config, kind, now, valid_at)?;
    // Asked for only now: see "Signatures" above.
    caller.require_auth();
    save_state(env, account, &acc);
    if let Submitted::Queued { active_from } = submitted {
        IntentQueued {
            account,
            req,
            at: now,
            active_from,
        }
        .publish(env);
    }
    Ok(submitted)
}

fn order_kind(req: &OrderReq) -> OrderKind {
    match req {
        OrderReq::Open(o) => OrderKind::Open {
            market: o.market,
            side: o.side.into(),
            notional: o.notional,
        },
        OrderReq::Close(position) => OrderKind::Close {
            position: *position,
        },
        OrderReq::Limit(o) => OrderKind::Limit {
            market: o.market,
            side: o.side.into(),
            notional: o.notional,
            price: o.price,
        },
        OrderReq::Stop(o) => OrderKind::Stop {
            market: o.market,
            side: o.side.into(),
            notional: o.notional,
            price: o.price,
        },
        OrderReq::Brackets(b) => OrderKind::Brackets {
            position: b.position,
            stop_loss: b.stop_loss,
            take_profit: b.take_profit,
        },
    }
}

fn order_req(kind: &OrderKind) -> OrderReq {
    match *kind {
        OrderKind::Open {
            market,
            side,
            notional,
        } => OrderReq::Open(OpenReq {
            market,
            side: side.into(),
            notional,
        }),
        OrderKind::Close { position } => OrderReq::Close(position),
        OrderKind::Limit {
            market,
            side,
            notional,
            price,
        } => OrderReq::Limit(PricedReq {
            market,
            side: side.into(),
            notional,
            price,
        }),
        OrderKind::Stop {
            market,
            side,
            notional,
            price,
        } => OrderReq::Stop(PricedReq {
            market,
            side: side.into(),
            notional,
            price,
        }),
        OrderKind::Brackets {
            position,
            stop_loss,
            take_profit,
        } => OrderReq::Brackets(BracketsReq {
            position,
            stop_loss,
            take_profit,
        }),
    }
}

/// Lazily fetched oracle prices for the ticks up to `until`.
struct Prices<'a> {
    oracle: OracleClient<'a>,
    markets: Vec<MarketSpec>,
    res: u64,
    until: u64,
    cache: [Option<(u64, Vec<Option<PriceData>>)>; MAX_MARKETS],
}

impl<'a> Prices<'a> {
    fn new(env: &'a Env, info: &AccountInfo, until: u64) -> Self {
        Prices {
            oracle: OracleClient::new(env, &info.oracle),
            markets: info.markets.clone(),
            res: info.resolution,
            until,
            cache: [None, None, None, None],
        }
    }

    fn get(&mut self, market: u32, t: u64) -> Option<i128> {
        if t > self.until {
            return None;
        }
        let res = self.res;
        let hit = matches!(
            &self.cache.get(market as usize)?,
            Some((from, v)) if t >= *from && (t - *from) / res < u64::from(v.len())
        );
        if !hit {
            let asset = self.markets.get(market)?.asset;
            let n = ((self.until - t) / res + 1).min(u64::from(RANGE_CHUNK)) as u32;
            let v = self.oracle.prices_range(&asset, &t, &n);
            self.cache[market as usize] = Some((t, v));
        }
        let (from, v) = self.cache[market as usize].as_ref()?;
        let pd = v.get(((t - from) / res) as u32)??;
        (pd.timestamp == t && pd.price > 0).then_some(pd.price)
    }
}

fn config_of(info: &AccountInfo) -> Result<Config, Error> {
    let n = info.markets.len();
    if n == 0 || n as usize > MAX_MARKETS {
        return Err(Error::InvalidConfig);
    }
    let mut leverage = [1u32; MAX_MARKETS];
    for (i, m) in info.markets.iter().enumerate() {
        leverage[i] = m.leverage;
    }
    let l = &info.limits;
    let config = Config {
        risk: RiskParams {
            start: l.start,
            daily_bps: l.daily_bps,
            trail_bps: l.trail_bps,
        },
        fee_ppm: l.fee_ppm,
        max_positions: l.max_positions,
        max_fill_delay_ticks: l.max_fill_delay_ticks,
        resolution: info.resolution,
        markets: n,
        leverage,
        idle_secs: l.idle_secs,
    };
    config.validate()?;
    Ok(config)
}

fn publish(env: &Env, account: u64, e: CoreEvent) {
    match e {
        CoreEvent::Filled {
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
        } => OrderFilled {
            account,
            order,
            position,
            market,
            side: side.into(),
            notional,
            price,
            tick,
            fee,
            realized,
            closing,
        }
        .publish(env),
        CoreEvent::Cancelled {
            order,
            reason,
            tick,
        } => OrderCancelled {
            account,
            order,
            reason: reason.into(),
            tick,
        }
        .publish(env),
        CoreEvent::Triggered { order, price, tick } => OrderTriggered {
            account,
            order,
            price,
            tick,
        }
        .publish(env),
        CoreEvent::Halted {
            tick,
            equity,
            breach,
        } => AccountHalted {
            account,
            tick,
            equity,
            breach: breach.into(),
        }
        .publish(env),
        CoreEvent::Expired { tick, equity } => AccountExpired {
            account,
            tick,
            equity,
        }
        .publish(env),
        CoreEvent::PriceMissing { market, tick } => TickGap {
            account,
            market,
            tick,
        }
        .publish(env),
        CoreEvent::Placed {
            order,
            kind,
            active_from,
            ..
        } => OrderPlaced {
            account,
            order,
            req: order_req(&kind),
            active_from,
        }
        .publish(env),
        CoreEvent::CancelAccepted {
            order, cancel_from, ..
        } => CancelAccepted {
            account,
            order,
            cancel_from,
        }
        .publish(env),
        CoreEvent::Rejected { at, error } => IntentRejected {
            account,
            at,
            error: Error::from(error) as u32,
        }
        .publish(env),
    }
}

// ---- Storage and conversions ----

const DAY_LEDGERS: u32 = 17_280;
const BUMP_THRESHOLD: u32 = 30 * DAY_LEDGERS;

fn extend_instance(env: &Env) {
    let max = env.storage().max_ttl();
    env.storage().instance().extend_ttl(BUMP_THRESHOLD, max);
}

/// Number the manager's next account.
fn next_id(env: &Env, manager: &Address) -> Result<u64, Error> {
    let key = DataKey::Manager(manager.clone());
    let store = env.storage().persistent();
    let opened: Opened = match store.get(&key) {
        Some(o) => o,
        None => {
            let inst = env.storage().instance();
            let managers: u64 = inst.get(&DataKey::Managers).unwrap_or(0);
            let next = managers.checked_add(1).ok_or(Error::Math)?;
            inst.set(&DataKey::Managers, &next);
            let first = managers
                .checked_mul(IDS_PER_MANAGER)
                .and_then(|n| n.checked_add(1))
                .ok_or(Error::Math)?;
            Opened { first, count: 0 }
        }
    };
    let id = opened.first.checked_add(opened.count).ok_or(Error::Math)?;
    let count = opened.count.checked_add(1).ok_or(Error::Math)?;
    if count >= IDS_PER_MANAGER {
        return Err(Error::Math);
    }
    let first = opened.first;
    store.set(&key, &Opened { first, count });
    store.extend_ttl(&key, BUMP_THRESHOLD, env.storage().max_ttl());
    Ok(id)
}

fn save_info(env: &Env, id: u64, info: &AccountInfo) {
    let key = DataKey::Info(id);
    env.storage().persistent().set(&key, info);
    let max = env.storage().max_ttl();
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, max);
}

fn load_info(env: &Env, id: u64) -> Result<AccountInfo, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Info(id))
        .ok_or(Error::AccountNotFound)
}

fn save_state(env: &Env, id: u64, acc: &Account) {
    let key = DataKey::State(id);
    env.storage().persistent().set(&key, &state_of(env, acc));
    let max = env.storage().max_ttl();
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, max);
    // Keep the info entry alive as long as the state.
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Info(id), BUMP_THRESHOLD, max);
    // And the venue itself: one that opens no new accounts still runs these.
    extend_instance(env);
}

fn load_state(env: &Env, id: u64) -> Result<Account, Error> {
    let s: AccountState = env
        .storage()
        .persistent()
        .get(&DataKey::State(id))
        .ok_or(Error::AccountNotFound)?;
    account_of(&s)
}

fn state_of(env: &Env, acc: &Account) -> AccountState {
    let mut positions = Vec::new(env);
    for p in acc.positions_by_id() {
        positions.push_back(PositionData {
            id: p.id,
            market: p.market,
            side: p.side.into(),
            notional: p.notional,
            entry: p.entry,
            mark: p.mark,
            marked_at: p.marked_at,
        });
    }
    let mut orders = Vec::new(env);
    for o in acc.orders_by_id() {
        orders.push_back(OrderData {
            id: o.id,
            req: order_req(&o.kind),
            active_from: o.active_from,
            cancel_from: o.cancel_from,
            triggered: o.triggered,
        });
    }
    AccountState {
        status: acc.status.into(),
        balance: acc.balance,
        hwm: acc.risk.hwm,
        floor: acc.risk.floor,
        day_index: acc.risk.day_index,
        sod: acc.risk.sod,
        cursor: acc.cursor,
        next_id: acc.next_id,
        positions,
        orders,
        intents: {
            let mut v = Vec::new(env);
            for i in acc.intents.iter().flatten() {
                v.push_back(IntentData {
                    at: i.at,
                    valid_at: i.valid_at,
                    req: match &i.kind {
                        IntentKind::Place(k) => IntentReq::Place(order_req(k)),
                        IntentKind::Cancel(id) => IntentReq::Cancel(*id),
                    },
                });
            }
            v
        },
        touched_at: acc.touched_at,
    }
}

fn account_of(s: &AccountState) -> Result<Account, Error> {
    if s.positions.len() as usize > MAX_POSITIONS
        || s.orders.len() as usize > MAX_ORDERS
        || s.intents.len() as usize > MAX_INTENTS
    {
        return Err(Error::InvalidConfig);
    }
    let mut positions = [None; MAX_POSITIONS];
    for (i, p) in s.positions.iter().enumerate() {
        positions[i] = Some(engine::Position {
            id: p.id,
            market: p.market,
            side: p.side.into(),
            notional: p.notional,
            entry: p.entry,
            mark: p.mark,
            marked_at: p.marked_at,
        });
    }
    let mut orders = [None; MAX_ORDERS];
    for (i, o) in s.orders.iter().enumerate() {
        orders[i] = Some(engine::Order {
            id: o.id,
            kind: order_kind(&o.req),
            active_from: o.active_from,
            cancel_from: o.cancel_from,
            triggered: o.triggered,
        });
    }
    Ok(Account {
        status: match s.status {
            Status::Active => CoreStatus::Active,
            Status::Halted => CoreStatus::Halted,
            Status::Expired => CoreStatus::Expired,
        },
        balance: s.balance,
        risk: RiskState {
            hwm: s.hwm,
            floor: s.floor,
            day_index: s.day_index,
            sod: s.sod,
        },
        cursor: s.cursor,
        next_id: s.next_id,
        positions,
        orders,
        intents: {
            let mut v = [None; MAX_INTENTS];
            for (n, i) in s.intents.iter().enumerate() {
                v[n] = Some(Intent {
                    at: i.at,
                    valid_at: i.valid_at,
                    kind: match &i.req {
                        IntentReq::Place(r) => IntentKind::Place(order_kind(r)),
                        IntentReq::Cancel(id) => IntentKind::Cancel(*id),
                    },
                });
            }
            v
        },
        touched_at: s.touched_at,
    })
}

impl From<CoreStatus> for Status {
    fn from(s: CoreStatus) -> Self {
        match s {
            CoreStatus::Active => Status::Active,
            CoreStatus::Halted => Status::Halted,
            CoreStatus::Expired => Status::Expired,
        }
    }
}

impl From<Side> for CoreSide {
    fn from(s: Side) -> Self {
        match s {
            Side::Long => CoreSide::Long,
            Side::Short => CoreSide::Short,
        }
    }
}

impl From<CoreSide> for Side {
    fn from(s: CoreSide) -> Self {
        match s {
            CoreSide::Long => Side::Long,
            CoreSide::Short => Side::Short,
        }
    }
}

impl From<CoreCancel> for CancelReason {
    fn from(r: CoreCancel) -> Self {
        match r {
            CoreCancel::User => CancelReason::User,
            CoreCancel::NoPrice => CancelReason::NoPrice,
            CoreCancel::Margin => CancelReason::Margin,
            CoreCancel::Halt => CancelReason::Halt,
            CoreCancel::PositionGone => CancelReason::PositionGone,
            CoreCancel::Expired => CancelReason::Expired,
        }
    }
}

impl From<CoreBreach> for Breach {
    fn from(b: CoreBreach) -> Self {
        match b {
            CoreBreach::Trailing => Breach::Trailing,
            CoreBreach::Daily => Breach::Daily,
        }
    }
}

#[cfg(test)]
mod test;
