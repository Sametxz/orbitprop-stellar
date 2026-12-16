//! Prop challenge: the first program on top of the venue.
//!
//! - **Products** are data: markets and risk limits for the venue account,
//!   phase targets and payout terms. The admin adds products and switches
//!   sales on or off; a product that has been sold is frozen.
//! - **join** takes the fee, reserves the product's payout cap in the vault
//!   and opens a venue account for the trader. The cap is the most one
//!   challenge can ever be paid, in total: it is reserved once, at join, and
//!   never topped up. Sales stop when the vault cannot reserve it, so every
//!   challenge's remaining payouts are always covered.
//! - **Phases.** Phase 1, phase 2 and the funded stage each run on a venue
//!   account of their own, opened at the start balance with the product's
//!   limits. The trader moves on with `progress` once the current account is
//!   flat and at its target. Moving on is the trader's own call, so no keeper
//!   or other caller can change the outcome. Only the current account counts:
//!   nothing done on a passed one can fail, advance or pay the challenge.
//! - **Failure.** A halted venue account fails the challenge and returns its
//!   reserve to the vault. A halt is final, so anyone may record it with
//!   `release`; trader calls record it too.
//! - **Payouts.** On the funded account the trader claims `split` of the
//!   realised profit above `start + buffer`, up to what is left of the
//!   challenge's reserve, at most once per `claim_gap_secs`. The venue
//!   balance is not reduced: the program counts the profit already paid for,
//!   so the same profit is never paid twice.
//! - **evaluate** describes a challenge as generic metrics plus the calls
//!   that would do something now, so a client can draw it without code
//!   specific to this program.
//!
//! The program is the account's manager on the venue. The venue never calls
//! back into the program.

#![no_std]

use orbit_core::engine::MAX_START;
use orbit_core::fixed::{div_ceil, mul_div_floor};
use orbit_core::margin::MAX_LEVERAGE;
use orbit_core::risk::daily_floor;
use orbit_core::MathError;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Env, Symbol, Vec,
};

const BPS: i128 = 10_000;

// ---- Venue interface (same XDR shapes as the venue contract) ----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketSpec {
    pub asset: Asset,
    pub leverage: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Limits {
    pub start: i128,
    pub daily_bps: u32,
    pub trail_bps: u32,
    pub fee_ppm: u32,
    pub max_positions: u32,
    pub max_fill_delay_ticks: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Active = 0,
    Halted = 1,
}

/// The venue's `AccountSummary`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountSummary {
    pub status: Status,
    pub balance: i128,
    pub equity: Option<i128>,
    pub hwm: i128,
    pub floor: i128,
    pub sod: i128,
    pub positions: u32,
    pub orders: u32,
    pub intents: u32,
    pub cursor: u64,
    pub settled: bool,
}

#[contractclient(name = "VenueClient")]
pub trait VenueInterface {
    fn open_account(
        env: Env,
        manager: Address,
        owner: Address,
        oracle: Address,
        markets: Vec<MarketSpec>,
        limits: Limits,
        finality_lag: u64,
    ) -> u64;
    fn summary(env: Env, account: u64) -> AccountSummary;
}

// ---- Types ----

/// Phase targets and payout terms of a product.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rules {
    /// Phase 1 profit target, bps of start.
    pub p1_bps: u32,
    /// Phase 2 profit target, bps of start (on a new account).
    pub p2_bps: u32,
    /// Trader's share of funded profit.
    pub split_bps: u32,
    /// Lifetime payout cap per challenge: `start * cap_bps * split_bps / 10^8`,
    /// reserved at join and never topped up.
    pub cap_bps: u32,
    /// Only profit above `start * (1 + buffer_bps / 10^4)` is paid.
    pub buffer_bps: u32,
    /// Seconds after funding or a payout before the next payout.
    pub claim_gap_secs: u64,
}

/// A challenge product, stored as data.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Product {
    pub name: Symbol,
    pub oracle: Address,
    /// Seconds after a tick before the oracle's price for it is final (0 for the demo oracle).
    pub finality_lag: u64,
    pub markets: Vec<MarketSpec>,
    pub limits: Limits,
    pub rules: Rules,
    /// Price in the program's token (7 decimals for SAC tokens).
    pub fee: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProductEntry {
    pub product: Product,
    pub active: bool,
    pub sold: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Stage {
    Phase1 = 0,
    Phase2 = 1,
    Funded = 2,
    Failed = 3,
}

/// One purchase. Its id is the venue account opened at join.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Challenge {
    pub id: u64,
    pub trader: Address,
    pub product: u32,
    /// The venue account of the current stage.
    pub account: u64,
    /// The account phase 2 ran on; 0 until phase 1 is passed.
    pub phase2: u64,
    pub stage: Stage,
    pub fee: i128,
    pub joined_at: u64,
    /// 0 until funded.
    pub funded_at: u64,
    /// Tokens held in the vault for this challenge's payouts.
    pub reserved: i128,
    /// Funded profit already paid for (before the split).
    pub claimed: i128,
    /// Tokens paid to the trader.
    pub paid: i128,
    pub last_claim_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Vault {
    /// Tokens not promised to anyone.
    pub free: i128,
    /// Tokens held for challenges' payouts.
    pub reserved: i128,
    pub total_fees: i128,
    pub total_paid: i128,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Unit {
    Token = 0,
    Bps = 1,
    Seconds = 2,
}

/// A generic indicator: `value` against `goal`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Metric {
    pub label: Symbol,
    pub value: i128,
    /// 0 when the metric has no goal.
    pub goal: i128,
    pub unit: Unit,
}

/// A challenge described for clients: where it stands, how it measures up,
/// and which calls would do something now (`progress`, `claim`, `release`,
/// or `advance` on the venue).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Evaluation {
    pub stage: Stage,
    pub account: u64,
    pub metrics: Vec<Metric>,
    pub actions: Vec<Symbol>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidProduct = 1,
    ProductNotFound = 2,
    ProductInactive = 3,
    /// A product that has been sold cannot change.
    ProductLocked = 4,
    ChallengeNotFound = 5,
    InsufficientFree = 6,
    InvalidAmount = 7,
    Overflow = 8,
    /// The vault cannot reserve this product's payout cap.
    InsufficientLiquidity = 9,
    /// Not possible at the challenge's stage.
    BadStage = 10,
    /// The account has open positions, orders or queued intents.
    NotFlat = 11,
    TargetNotMet = 12,
    /// The venue account is too far behind for one call; advance it first.
    AccountBehind = 13,
    /// Payouts start once the trailing floor has locked at the start balance.
    FloorNotLocked = 14,
    ClaimTooEarly = 15,
    NothingToClaim = 16,
    NotTrader = 17,
    /// Storage the constructor writes is missing; cannot happen.
    Internal = 18,
}

impl From<MathError> for Error {
    fn from(_: MathError) -> Self {
        Error::Overflow
    }
}

// ---- Events ----

#[contractevent(topics = ["product_added"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProductAdded {
    #[topic]
    pub product: u32,
    pub name: Symbol,
    pub fee: i128,
}

#[contractevent(topics = ["product_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProductUpdated {
    #[topic]
    pub product: u32,
}

#[contractevent(topics = ["product_active"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProductActive {
    #[topic]
    pub product: u32,
    pub active: bool,
}

#[contractevent(topics = ["joined"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Joined {
    #[topic]
    pub trader: Address,
    pub product: u32,
    pub account: u64,
    pub fee: i128,
    pub reserved: i128,
}

#[contractevent(topics = ["phase_advanced"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PhaseAdvanced {
    #[topic]
    pub challenge: u64,
    pub stage: Stage,
    /// The account opened for the new stage.
    pub account: u64,
}

#[contractevent(topics = ["challenge_failed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChallengeFailed {
    #[topic]
    pub challenge: u64,
    /// The stage it failed in.
    pub stage: Stage,
    /// Reserve returned to the vault's free funds.
    pub released: i128,
}

#[contractevent(topics = ["payout_sent"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutSent {
    #[topic]
    pub challenge: u64,
    pub trader: Address,
    pub amount: i128,
    /// What the challenge may still be paid, in total.
    pub remaining: i128,
}

#[contractevent(topics = ["vault_funded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFunded {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contractevent(topics = ["vault_withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWithdrawn {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

// ---- Storage ----

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Venue,
    Token,
    Vault,
    ProductCount,
    Product(u32),
    Challenge(u64),
    /// Challenges a trader has joined, oldest first.
    Trader(Address),
}

const DAY_LEDGERS: u32 = 17_280;
const BUMP_THRESHOLD: u32 = 30 * DAY_LEDGERS;

#[contract]
pub struct PropChallenge;

#[contractimpl]
impl PropChallenge {
    pub fn __constructor(env: Env, admin: Address, venue: Address, token: Address) {
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Venue, &venue);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::Vault, &Vault::default());
        s.set(&DataKey::ProductCount, &0u32);
    }

    /// Add a product. Admin only. Returns its id (0-based).
    pub fn add_product(env: Env, product: Product, active: bool) -> Result<u32, Error> {
        read_admin(&env).require_auth();
        validate(&product)?;
        let id: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ProductCount)
            .unwrap_or(0);
        let next = id.checked_add(1).ok_or(Error::Overflow)?;
        env.storage().instance().set(&DataKey::ProductCount, &next);
        let name = product.name.clone();
        let fee = product.fee;
        save_product(
            &env,
            id,
            &ProductEntry {
                product,
                active,
                sold: 0,
            },
        );
        bump_instance(&env);
        ProductAdded {
            product: id,
            name,
            fee,
        }
        .publish(&env);
        Ok(id)
    }

    /// Replace a product's rules. Admin only; refused once it has been sold.
    pub fn update_product(env: Env, id: u32, product: Product) -> Result<(), Error> {
        read_admin(&env).require_auth();
        let mut entry = load_product(&env, id)?;
        if entry.sold > 0 {
            return Err(Error::ProductLocked);
        }
        validate(&product)?;
        entry.product = product;
        save_product(&env, id, &entry);
        ProductUpdated { product: id }.publish(&env);
        Ok(())
    }

    /// Start or stop sales of a product. Admin only. Affects new sales only.
    pub fn set_active(env: Env, id: u32, active: bool) -> Result<(), Error> {
        read_admin(&env).require_auth();
        let mut entry = load_product(&env, id)?;
        entry.active = active;
        save_product(&env, id, &entry);
        ProductActive {
            product: id,
            active,
        }
        .publish(&env);
        Ok(())
    }

    /// Buy a challenge: pay the fee, reserve the payout cap and get a venue
    /// account. Returns the challenge id (the account id).
    pub fn join(env: Env, trader: Address, product: u32) -> Result<u64, Error> {
        trader.require_auth();
        let mut entry = load_product(&env, product)?;
        if !entry.active {
            return Err(Error::ProductInactive);
        }
        let p = entry.product.clone();
        let fee = p.fee;
        let cap = cap_amount(&p)?;
        let mut vault = read_vault(&env);
        let free = vault
            .free
            .checked_add(fee)
            .and_then(|f| f.checked_sub(cap))
            .ok_or(Error::Overflow)?;
        if free < 0 {
            return Err(Error::InsufficientLiquidity);
        }
        let this = env.current_contract_address();
        token::Client::new(&env, &token_address(&env)).transfer(&trader, &this, &fee);
        let account = open_account(&env, &trader, &p);

        vault.free = free;
        vault.reserved = vault.reserved.checked_add(cap).ok_or(Error::Overflow)?;
        vault.total_fees = vault.total_fees.checked_add(fee).ok_or(Error::Overflow)?;
        save_vault(&env, &vault);
        entry.sold = entry.sold.checked_add(1).ok_or(Error::Overflow)?;
        save_product(&env, product, &entry);

        save_challenge(
            &env,
            &Challenge {
                id: account,
                trader: trader.clone(),
                product,
                account,
                phase2: 0,
                stage: Stage::Phase1,
                fee,
                joined_at: env.ledger().timestamp(),
                funded_at: 0,
                reserved: cap,
                claimed: 0,
                paid: 0,
                last_claim_at: 0,
            },
        );
        let key = DataKey::Trader(trader.clone());
        let mut mine: Vec<u64> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| Vec::new(&env));
        mine.push_back(account);
        env.storage().persistent().set(&key, &mine);
        bump_persistent(&env, &key);
        bump_instance(&env);

        Joined {
            trader,
            product,
            account,
            fee,
            reserved: cap,
        }
        .publish(&env);
        Ok(account)
    }

    /// Move to the next stage (phase 1 -> phase 2 -> funded) on a new account.
    /// The current account must be up to date, flat and at its target. If it
    /// has halted, the challenge fails instead and the call succeeds so the
    /// failure is recorded. Returns the stage after.
    pub fn progress(env: Env, trader: Address, challenge: u64) -> Result<Stage, Error> {
        let mut ch = load_challenge(&env, challenge)?;
        authorize(&ch, &trader)?;
        let s = venue(&env).summary(&ch.account);
        if fail_if_halted(&env, &mut ch, &s)? {
            return Ok(Stage::Failed);
        }
        let p = load_product(&env, ch.product)?.product;
        let (target, next) = match ch.stage {
            Stage::Phase1 => (p.rules.p1_bps, Stage::Phase2),
            Stage::Phase2 => (p.rules.p2_bps, Stage::Funded),
            Stage::Funded | Stage::Failed => return Err(Error::BadStage),
        };
        ready(&s)?;
        if s.balance < target_of(p.limits.start, target)? {
            return Err(Error::TargetNotMet);
        }
        ch.stage = next;
        ch.account = open_account(&env, &ch.trader, &p);
        if next == Stage::Phase2 {
            ch.phase2 = ch.account;
        } else {
            ch.funded_at = env.ledger().timestamp();
        }
        save_challenge(&env, &ch);
        PhaseAdvanced {
            challenge,
            stage: ch.stage,
            account: ch.account,
        }
        .publish(&env);
        Ok(ch.stage)
    }

    /// Record that a challenge's account has halted: the challenge fails and
    /// its reserve returns to the vault. Anyone may call it; a halt is final.
    /// Returns the stage after (unchanged if the account has not halted).
    pub fn release(env: Env, challenge: u64) -> Result<Stage, Error> {
        let mut ch = load_challenge(&env, challenge)?;
        if ch.stage == Stage::Failed {
            return Ok(Stage::Failed);
        }
        let s = venue(&env).summary(&ch.account);
        fail_if_halted(&env, &mut ch, &s)?;
        Ok(ch.stage)
    }

    /// Pay the trader their share of the funded account's profit. Returns the
    /// amount paid; 0 if the account has halted (the challenge then fails).
    pub fn claim(env: Env, trader: Address, challenge: u64) -> Result<i128, Error> {
        let mut ch = load_challenge(&env, challenge)?;
        authorize(&ch, &trader)?;
        if ch.stage != Stage::Funded {
            return Err(Error::BadStage);
        }
        let s = venue(&env).summary(&ch.account);
        if fail_if_halted(&env, &mut ch, &s)? {
            return Ok(0);
        }
        let p = load_product(&env, ch.product)?.product;
        ready(&s)?;
        if s.floor < p.limits.start {
            return Err(Error::FloorNotLocked);
        }
        let now = env.ledger().timestamp();
        if !gap_passed(&p, &ch, now) {
            return Err(Error::ClaimTooEarly);
        }
        let paid = payable(&p, &ch, s.balance)?;
        if paid <= 0 {
            return Err(Error::NothingToClaim);
        }
        // Profit used up by this payout, rounded up (against the trader).
        let used = div_ceil(
            paid.checked_mul(BPS).ok_or(Error::Overflow)?,
            i128::from(p.rules.split_bps),
        )?;
        ch.claimed = ch.claimed.checked_add(used).ok_or(Error::Overflow)?;
        ch.paid = ch.paid.checked_add(paid).ok_or(Error::Overflow)?;
        ch.reserved = ch.reserved.checked_sub(paid).ok_or(Error::Overflow)?;
        ch.last_claim_at = now;
        let mut vault = read_vault(&env);
        vault.reserved = vault.reserved.checked_sub(paid).ok_or(Error::Overflow)?;
        vault.total_paid = vault.total_paid.checked_add(paid).ok_or(Error::Overflow)?;
        // The reserve is never topped up: the cap bounds all payouts of a
        // challenge together, not each payout.
        save_vault(&env, &vault);
        save_challenge(&env, &ch);
        token::Client::new(&env, &token_address(&env)).transfer(
            &env.current_contract_address(),
            &ch.trader,
            &paid,
        );
        PayoutSent {
            challenge,
            trader: ch.trader.clone(),
            amount: paid,
            remaining: ch.reserved,
        }
        .publish(&env);
        Ok(paid)
    }

    /// Add tokens to the vault's free funds. Anyone may.
    pub fn fund_vault(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut v = read_vault(&env);
        v.free = v.free.checked_add(amount).ok_or(Error::Overflow)?;
        token::Client::new(&env, &token_address(&env)).transfer(
            &from,
            env.current_contract_address(),
            &amount,
        );
        save_vault(&env, &v);
        VaultFunded { from, amount }.publish(&env);
        Ok(())
    }

    /// Move tokens out of the vault. Admin only, `free` funds only.
    pub fn withdraw_free(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        read_admin(&env).require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut v = read_vault(&env);
        if amount > v.free {
            return Err(Error::InsufficientFree);
        }
        v.free = v.free.checked_sub(amount).ok_or(Error::InsufficientFree)?;
        save_vault(&env, &v);
        token::Client::new(&env, &token_address(&env)).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        VaultWithdrawn { to, amount }.publish(&env);
        Ok(())
    }

    // ---- Reads ----

    /// Where a challenge stands, as generic metrics, and what can be done now.
    pub fn evaluate(env: Env, challenge: u64) -> Result<Evaluation, Error> {
        let ch = load_challenge(&env, challenge)?;
        let p = load_product(&env, ch.product)?.product;
        let s = venue(&env).summary(&ch.account);
        let halted = s.status == Status::Halted;
        let stage = if halted { Stage::Failed } else { ch.stage };
        let start = p.limits.start;
        let can_act = s.settled && s.positions == 0 && s.orders == 0 && s.intents == 0;

        let mut metrics = Vec::new(&env);
        let mut actions = Vec::new(&env);
        let token = |label: &str, value: i128, goal: i128| Metric {
            label: Symbol::new(&env, label),
            value,
            goal,
            unit: Unit::Token,
        };
        if halted && ch.stage != Stage::Failed {
            actions.push_back(Symbol::new(&env, "release"));
        }
        if !halted && !s.settled {
            actions.push_back(Symbol::new(&env, "advance"));
        }
        if stage != Stage::Failed {
            // Distance from equity to the nearer halt floor.
            let floor = s.floor.max(daily_floor(s.sod, p.limits.daily_bps)?);
            let room = s
                .equity
                .unwrap_or(s.balance)
                .checked_sub(floor)
                .ok_or(Error::Overflow)?;
            metrics.push_back(token("room_to_floor", room, 0));
        }
        match stage {
            Stage::Phase1 | Stage::Phase2 => {
                let bps = if stage == Stage::Phase1 {
                    p.rules.p1_bps
                } else {
                    p.rules.p2_bps
                };
                let goal = target_of(start, bps)?
                    .checked_sub(start)
                    .ok_or(Error::Overflow)?;
                let profit = s.balance.checked_sub(start).ok_or(Error::Overflow)?;
                metrics.push_back(token("profit", profit, goal));
                if can_act && profit >= goal {
                    actions.push_back(Symbol::new(&env, "progress"));
                }
            }
            Stage::Funded => {
                let owed = payable(&p, &ch, s.balance)?.max(0);
                metrics.push_back(token("claimable", owed, 0));
                metrics.push_back(token("reserved", ch.reserved, 0));
                metrics.push_back(token("paid", ch.paid, 0));
                let now = env.ledger().timestamp();
                if owed > 0 && can_act && s.floor >= start && gap_passed(&p, &ch, now) {
                    actions.push_back(Symbol::new(&env, "claim"));
                }
            }
            Stage::Failed => {
                metrics.push_back(token("paid", ch.paid, 0));
            }
        }
        Ok(Evaluation {
            stage,
            account: ch.account,
            metrics,
            actions,
        })
    }

    pub fn product(env: Env, id: u32) -> Result<ProductEntry, Error> {
        load_product(&env, id)
    }

    /// Challenges `trader` has joined, oldest first.
    pub fn challenges_of(env: Env, trader: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::Trader(trader))
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn products(env: Env) -> Vec<ProductEntry> {
        let n: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ProductCount)
            .unwrap_or(0);
        let mut out = Vec::new(&env);
        for id in 0..n {
            if let Ok(p) = load_product(&env, id) {
                out.push_back(p);
            }
        }
        out
    }

    pub fn challenge(env: Env, id: u64) -> Result<Challenge, Error> {
        load_challenge(&env, id)
    }

    pub fn vault(env: Env) -> Vault {
        read_vault(&env)
    }

    pub fn venue(env: Env) -> Address {
        venue_address(&env)
    }

    pub fn token(env: Env) -> Address {
        token_address(&env)
    }

    pub fn admin(env: Env) -> Address {
        read_admin(&env)
    }
}

// ---- Rules ----

/// The venue's own checks plus the program's rules, so a product that cannot
/// work is refused when it is added rather than at the first join.
fn validate(p: &Product) -> Result<(), Error> {
    let l = &p.limits;
    let r = &p.rules;
    let ok = p.fee > 0
        && !p.markets.is_empty()
        && p.markets.len() <= 4
        && p.markets
            .iter()
            .all(|m| (1..=MAX_LEVERAGE).contains(&m.leverage))
        && (1..=MAX_START).contains(&l.start)
        && (1..=10_000).contains(&l.daily_bps)
        && (1..10_000).contains(&l.trail_bps)
        && l.fee_ppm < 1_000_000
        && (1..=5).contains(&l.max_positions)
        && l.max_fill_delay_ticks <= 100
        && p.finality_lag <= 86_400
        && (1..=10_000).contains(&r.p1_bps)
        && (1..=10_000).contains(&r.p2_bps)
        && (1..=10_000).contains(&r.split_bps)
        && (1..=10_000).contains(&r.cap_bps)
        && r.buffer_bps <= 10_000
        && r.claim_gap_secs <= 365 * 86_400;
    // Rounded down to nothing, the payout could never be paid.
    if ok && cap_amount(p)? > 0 {
        Ok(())
    } else {
        Err(Error::InvalidProduct)
    }
}

/// `start + ceil(start * bps / 10^4)`.
fn target_of(start: i128, bps: u32) -> Result<i128, Error> {
    let up = div_ceil(
        start.checked_mul(i128::from(bps)).ok_or(Error::Overflow)?,
        BPS,
    )?;
    start.checked_add(up).ok_or(Error::Overflow)
}

/// Lifetime payout cap: `floor(start * cap_bps * split_bps / 10^8)`.
fn cap_amount(p: &Product) -> Result<i128, Error> {
    let r = &p.rules;
    let n = p
        .limits
        .start
        .checked_mul(i128::from(r.cap_bps))
        .and_then(|x| x.checked_mul(i128::from(r.split_bps)))
        .ok_or(Error::Overflow)?;
    Ok(n / (BPS * BPS))
}

/// What a claim would pay for a funded `balance`, before the timing and
/// flatness checks: `min(floor(excess * split / 10^4), reserved)` with
/// `excess = balance - (start + buffer) - claimed`; 0 if there is no excess.
fn payable(p: &Product, ch: &Challenge, balance: i128) -> Result<i128, Error> {
    let threshold = target_of(p.limits.start, p.rules.buffer_bps)?;
    let excess = balance
        .checked_sub(threshold)
        .and_then(|x| x.checked_sub(ch.claimed))
        .ok_or(Error::Overflow)?;
    if excess <= 0 {
        return Ok(0);
    }
    let share = mul_div_floor(excess, i128::from(p.rules.split_bps), BPS)?;
    Ok(share.min(ch.reserved))
}

fn gap_passed(p: &Product, ch: &Challenge, now: u64) -> bool {
    now.saturating_sub(ch.funded_at.max(ch.last_claim_at)) >= p.rules.claim_gap_secs
}

/// The account must be current and flat before a stage change or a payout.
fn ready(s: &AccountSummary) -> Result<(), Error> {
    if !s.settled {
        return Err(Error::AccountBehind);
    }
    if s.positions > 0 || s.orders > 0 || s.intents > 0 {
        return Err(Error::NotFlat);
    }
    Ok(())
}

/// If the account has halted, fail the challenge and release its reserve.
/// Returns whether the challenge is (now) failed.
fn fail_if_halted(env: &Env, ch: &mut Challenge, s: &AccountSummary) -> Result<bool, Error> {
    if ch.stage == Stage::Failed {
        return Ok(true);
    }
    if s.status != Status::Halted {
        return Ok(false);
    }
    let released = ch.reserved;
    let mut vault = read_vault(env);
    vault.free = vault.free.checked_add(released).ok_or(Error::Overflow)?;
    vault.reserved = vault
        .reserved
        .checked_sub(released)
        .ok_or(Error::Overflow)?;
    save_vault(env, &vault);
    let stage = ch.stage;
    ch.stage = Stage::Failed;
    ch.reserved = 0;
    save_challenge(env, ch);
    ChallengeFailed {
        challenge: ch.id,
        stage,
        released,
    }
    .publish(env);
    Ok(true)
}

fn authorize(ch: &Challenge, trader: &Address) -> Result<(), Error> {
    if *trader != ch.trader {
        return Err(Error::NotTrader);
    }
    trader.require_auth();
    Ok(())
}

fn open_account(env: &Env, trader: &Address, p: &Product) -> u64 {
    venue(env).open_account(
        &env.current_contract_address(),
        trader,
        &p.oracle,
        &p.markets,
        &p.limits,
        &p.finality_lag,
    )
}

// ---- Storage ----

fn venue(env: &Env) -> VenueClient<'_> {
    VenueClient::new(env, &venue_address(env))
}

fn read_admin(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .unwrap_or_else(|| panic_with_error!(env, Error::Internal))
}

fn venue_address(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Venue)
        .unwrap_or_else(|| panic_with_error!(env, Error::Internal))
}

fn token_address(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Token)
        .unwrap_or_else(|| panic_with_error!(env, Error::Internal))
}

fn read_vault(env: &Env) -> Vault {
    env.storage()
        .instance()
        .get(&DataKey::Vault)
        .unwrap_or_default()
}

fn save_vault(env: &Env, v: &Vault) {
    env.storage().instance().set(&DataKey::Vault, v);
}

fn load_product(env: &Env, id: u32) -> Result<ProductEntry, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Product(id))
        .ok_or(Error::ProductNotFound)
}

fn save_product(env: &Env, id: u32, entry: &ProductEntry) {
    let key = DataKey::Product(id);
    env.storage().persistent().set(&key, entry);
    bump_persistent(env, &key);
}

fn load_challenge(env: &Env, id: u64) -> Result<Challenge, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Challenge(id))
        .ok_or(Error::ChallengeNotFound)
}

fn save_challenge(env: &Env, ch: &Challenge) {
    let key = DataKey::Challenge(ch.id);
    env.storage().persistent().set(&key, ch);
    bump_persistent(env, &key);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage()
        .persistent()
        .extend_ttl(key, BUMP_THRESHOLD, max);
}

fn bump_instance(env: &Env) {
    let max = env.storage().max_ttl();
    env.storage().instance().extend_ttl(BUMP_THRESHOLD, max);
}

#[cfg(test)]
mod attack_test;
#[cfg(test)]
mod test;
