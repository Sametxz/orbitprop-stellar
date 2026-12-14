//! Prop challenge: the first program on top of the venue.
//!
//! v0 scope: a product list stored as data and `join`, which takes the fee in
//! the program's token and opens a venue account for the buyer with the
//! product's markets and risk limits. Phases, evaluation and claims come later.
//!
//! - The admin adds products and can switch sales on or off. A product that
//!   has been sold is frozen: its rules can never change afterwards.
//! - Fees go to the program's vault (`free`); the admin can withdraw only `free`.
//! - The program is the account's manager on the venue. The venue never calls
//!   back into the program.

#![no_std]

use orbit_core::engine::MAX_START;
use orbit_core::margin::MAX_LEVERAGE;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, Env, Symbol, Vec,
};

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
}

// ---- Types ----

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

/// One purchase: a venue account owned by `trader`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Challenge {
    pub trader: Address,
    pub product: u32,
    pub account: u64,
    pub fee: i128,
    pub joined_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Vault {
    pub free: i128,
    pub total_fees: i128,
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
    /// Accounts a trader has joined, oldest first.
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

    /// Buy a challenge: pay the fee and get a venue account. Returns the account id.
    pub fn join(env: Env, trader: Address, product: u32) -> Result<u64, Error> {
        trader.require_auth();
        let mut entry = load_product(&env, product)?;
        if !entry.active {
            return Err(Error::ProductInactive);
        }
        let fee = entry.product.fee;
        let this = env.current_contract_address();

        let token = token::Client::new(&env, &token_address(&env));
        token.transfer(&trader, &this, &fee);

        let venue = VenueClient::new(&env, &venue_address(&env));
        let p = &entry.product;
        let account = venue.open_account(
            &this,
            &trader,
            &p.oracle,
            &p.markets,
            &p.limits,
            &p.finality_lag,
        );

        let mut vault = read_vault(&env);
        vault.free = vault.free.checked_add(fee).ok_or(Error::Overflow)?;
        vault.total_fees = vault.total_fees.checked_add(fee).ok_or(Error::Overflow)?;
        env.storage().instance().set(&DataKey::Vault, &vault);

        entry.sold = entry.sold.checked_add(1).ok_or(Error::Overflow)?;
        save_product(&env, product, &entry);

        let challenge = Challenge {
            trader: trader.clone(),
            product,
            account,
            fee,
            joined_at: env.ledger().timestamp(),
        };
        let key = DataKey::Challenge(account);
        env.storage().persistent().set(&key, &challenge);
        bump_persistent(&env, &key);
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
        }
        .publish(&env);
        Ok(account)
    }

    /// Move fees out of the vault. Admin only, `free` funds only.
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
        env.storage().instance().set(&DataKey::Vault, &v);
        token::Client::new(&env, &token_address(&env)).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        VaultWithdrawn { to, amount }.publish(&env);
        Ok(())
    }

    // ---- Reads ----

    pub fn product(env: Env, id: u32) -> Result<ProductEntry, Error> {
        load_product(&env, id)
    }

    /// Venue accounts `trader` has joined, oldest first.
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

    pub fn challenge(env: Env, account: u64) -> Result<Challenge, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Challenge(account))
            .ok_or(Error::ChallengeNotFound)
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

/// The venue's own checks, so a product that cannot open accounts is refused
/// when it is added rather than at the first join.
fn validate(p: &Product) -> Result<(), Error> {
    let l = &p.limits;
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
        && p.finality_lag <= 86_400;
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidProduct)
    }
}

fn read_admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn venue_address(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Venue).unwrap()
}

fn token_address(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Token).unwrap()
}

fn read_vault(env: &Env) -> Vault {
    env.storage()
        .instance()
        .get(&DataKey::Vault)
        .unwrap_or_default()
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
mod test;
