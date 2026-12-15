//! SEP-40 adapter over a Reflector feed, with a write-once price archive.
//!
//! The venue reads prices tick by tick with `prices_range`, which Reflector
//! does not have, and Reflector keeps only about a day of history. This
//! contract closes both gaps without trusting anyone:
//!
//! - It has no admin and no upgrade path. The source feed, its resolution and
//!   its decimals are fixed at construction.
//! - `record(assets, t)` copies the price the source published for tick `t`
//!   into storage, once. Anyone may call it (the keeper does, every tick); a
//!   caller can only copy what the source holds for exactly that tick, never
//!   choose a value, and a recorded price never changes.
//! - Reads (`prices_range`, `price`) return the archived price when there is
//!   one and otherwise ask the source. A price counts only if the source
//!   returns it with exactly the requested timestamp (Reflector answers an
//!   off-tick time with the previous tick, which is not the same tick).
//!
//! Path independence: while the source still holds tick `t`, a read returns
//! the same value whether or not it was recorded. Once the source has dropped
//! `t`, only a recorded price is left; that is why the keeper records every
//! tick. To bound the work of one call, `prices_range` asks the source for at
//! most [`MAX_SOURCE_READS`] unrecorded ticks and returns a shorter list after
//! that; the venue then asks again from the first missing tick, so a cut never
//! turns into a missing price.

#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Env, Symbol, Vec,
};

/// Ticks per archive entry.
pub const CHUNK_TICKS: u64 = 32;
/// Largest number of records `prices_range` returns.
pub const MAX_RANGE: u32 = 32;
/// Unrecorded ticks one `prices_range` call looks up in the source.
pub const MAX_SOURCE_READS: u32 = 8;
/// Largest number of assets one `record` call takes.
pub const MAX_RECORD_ASSETS: u32 = 8;
/// Bump the instance once its TTL falls below ~30 days (5 s ledgers).
const BUMP_THRESHOLD: u32 = 30 * 17_280;

/// Asset identifier, the same shape as Reflector's SEP-40 `Asset`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record. `timestamp` is in seconds and aligned to the resolution.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// The source feed's SEP-40 functions this adapter uses.
#[contractclient(name = "SourceClient")]
pub trait Source {
    fn resolution(env: Env) -> u32;
    fn decimals(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The source reports a resolution of zero or more than 38 decimals.
    InvalidSource = 1,
    /// `t` is not a multiple of the resolution.
    Unaligned = 2,
    /// More than `MAX_RECORD_ASSETS` assets in one `record` call.
    TooManyAssets = 3,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Source,
    Resolution,
    Decimals,
    /// Archived prices of ticks `[k * CHUNK_TICKS, (k + 1) * CHUNK_TICKS)`
    /// (counted in ticks since the epoch); 0 means not recorded.
    Chunk(Asset, u64),
}

/// Emitted once per archived price.
#[contractevent(topics = ["recorded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Recorded {
    #[topic]
    pub asset: Asset,
    pub timestamp: u64,
    pub price: i128,
}

#[contract]
pub struct ReflectorAdapter;

#[contractimpl]
impl ReflectorAdapter {
    pub fn __constructor(env: Env, source: Address) {
        let src = SourceClient::new(&env, &source);
        let resolution = src.resolution();
        let decimals = src.decimals();
        if resolution == 0 || decimals > 38 {
            panic_with_error!(&env, Error::InvalidSource);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Source, &source);
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Decimals, &decimals);
        s.extend_ttl(BUMP_THRESHOLD, env.storage().max_ttl());
    }

    /// The feed this adapter reads.
    pub fn source(env: Env) -> Address {
        read_source(&env)
    }

    /// Seconds per tick (SEP-40).
    pub fn resolution(env: Env) -> u32 {
        read_resolution(&env)
    }

    /// Decimals of every price (SEP-40).
    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Decimals)
            .unwrap_or(0)
    }

    /// Price of `asset` at tick `timestamp`: archived, else from the source if
    /// it still holds exactly that tick (SEP-40).
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let res = u64::from(read_resolution(&env));
        if !timestamp.is_multiple_of(res) {
            return None;
        }
        archived(&env, &asset, timestamp, res).or_else(|| from_source(&env, &asset, timestamp))
    }

    /// The source's latest price (SEP-40), for display.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        SourceClient::new(&env, &read_source(&env))
            .try_lastprice(&asset)
            .ok()
            .and_then(|r| r.ok())
            .flatten()
    }

    /// Prices of ticks `from, from + res, ...`, at most `n` (and at most
    /// [`MAX_RANGE`]) of them. Stops early, returning fewer records, after
    /// [`MAX_SOURCE_READS`] lookups in the source; ask again from there.
    pub fn prices_range(env: Env, asset: Asset, from: u64, n: u32) -> Vec<Option<PriceData>> {
        let res = u64::from(read_resolution(&env));
        let mut out = Vec::new(&env);
        let mut chunk: Option<(u64, Option<Vec<i128>>)> = None;
        let mut reads = 0u32;
        for i in 0..n.min(MAX_RANGE) {
            let Some(t) = u64::from(i)
                .checked_mul(res)
                .and_then(|d| from.checked_add(d))
            else {
                break;
            };
            if !t.is_multiple_of(res) {
                out.push_back(None);
                continue;
            }
            let (k, slot) = chunk_slot(t, res);
            if chunk.as_ref().is_none_or(|(ck, _)| *ck != k) {
                chunk = Some((k, read_chunk(&env, &asset, k)));
            }
            let saved = chunk
                .as_ref()
                .and_then(|(_, c)| c.as_ref())
                .and_then(|c| c.get(slot))
                .filter(|p| *p > 0);
            match saved {
                Some(price) => out.push_back(Some(PriceData {
                    price,
                    timestamp: t,
                })),
                None => {
                    if reads == MAX_SOURCE_READS {
                        break;
                    }
                    reads += 1;
                    out.push_back(from_source(&env, &asset, t));
                }
            }
        }
        out
    }

    /// Archive the source's prices for tick `t` of each asset that has one
    /// and is not archived yet. Anyone may call it. Returns how many were archived.
    pub fn record(env: Env, assets: Vec<Asset>, t: u64) -> Result<u32, Error> {
        if assets.len() > MAX_RECORD_ASSETS {
            return Err(Error::TooManyAssets);
        }
        let res = u64::from(read_resolution(&env));
        if !t.is_multiple_of(res) {
            return Err(Error::Unaligned);
        }
        let (k, slot) = chunk_slot(t, res);
        let mut count = 0u32;
        for asset in assets.iter() {
            let mut c = read_chunk(&env, &asset, k).unwrap_or_else(|| empty_chunk(&env));
            if c.get(slot).unwrap_or(0) > 0 {
                continue;
            }
            let Some(pd) = from_source(&env, &asset, t) else {
                continue;
            };
            c.set(slot, pd.price);
            let key = DataKey::Chunk(asset.clone(), k);
            let p = env.storage().persistent();
            p.set(&key, &c);
            p.extend_ttl(&key, BUMP_THRESHOLD, env.storage().max_ttl());
            Recorded {
                asset,
                timestamp: t,
                price: pd.price,
            }
            .publish(&env);
            count += 1;
        }
        env.storage()
            .instance()
            .extend_ttl(BUMP_THRESHOLD, env.storage().max_ttl());
        Ok(count)
    }
}

fn read_source(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Source)
        .unwrap_or_else(|| panic_with_error!(env, Error::InvalidSource))
}

fn read_resolution(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::Resolution)
        .unwrap_or_else(|| panic_with_error!(env, Error::InvalidSource))
}

/// Archive entry and slot of an aligned tick.
fn chunk_slot(t: u64, res: u64) -> (u64, u32) {
    let tick = t / res;
    (tick / CHUNK_TICKS, (tick % CHUNK_TICKS) as u32)
}

fn empty_chunk(env: &Env) -> Vec<i128> {
    let mut v = Vec::new(env);
    for _ in 0..CHUNK_TICKS {
        v.push_back(0);
    }
    v
}

fn read_chunk(env: &Env, asset: &Asset, k: u64) -> Option<Vec<i128>> {
    env.storage()
        .persistent()
        .get(&DataKey::Chunk(asset.clone(), k))
}

fn archived(env: &Env, asset: &Asset, t: u64, res: u64) -> Option<PriceData> {
    let (k, slot) = chunk_slot(t, res);
    let price = read_chunk(env, asset, k)?.get(slot).filter(|p| *p > 0)?;
    Some(PriceData {
        price,
        timestamp: t,
    })
}

/// The source's price for exactly tick `t`. A failing call (for example an
/// asset the source does not list) counts as no price.
fn from_source(env: &Env, asset: &Asset, t: u64) -> Option<PriceData> {
    let pd = SourceClient::new(env, &read_source(env))
        .try_price(asset, &t)
        .ok()?
        .ok()??;
    (pd.timestamp == t && pd.price > 0).then_some(pd)
}

#[cfg(test)]
mod test;
