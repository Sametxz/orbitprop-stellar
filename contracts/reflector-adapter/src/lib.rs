//! SEP-40 adapter over a Reflector feed, read from an append-only archive.
//!
//! The venue reads prices tick by tick with `prices_range`, which Reflector
//! does not have, and Reflector keeps only about a day of history. Reading
//! the feed directly would also make an outcome depend on when it was read:
//! a tick read before the feed published it, or after the feed dropped it,
//! has no price, while the same tick read in between has one. So this
//! contract answers every read from its own archive and never from the feed:
//!
//! - It has no admin and no upgrade path. The feed, its resolution, its
//!   decimals and the assets archived are fixed at construction.
//! - **A price is served under the time its trades began.** What the feed
//!   publishes for a time is the average of the trades in the window that ends
//!   there, one resolution long. Shortly before that time nearly all of the
//!   average is known, and an order placed then would fill at a price its
//!   trader could work out. So the price of tick `t` here is the feed's for
//!   `t + resolution`: the average of the trades in `[t, t + resolution)`. An
//!   order fills at a tick after it was placed, so at trades nobody had made.
//! - The archive grows one tick at a time, in order, with no holes. `record`
//!   (anyone may call it; the keeper does every tick) copies the next ticks
//!   after the archive's head, and only ticks the feed has already published.
//!   For each asset it stores the price the feed has for exactly that tick, or
//!   nothing if the feed has none (a gap). A price that is missing while the
//!   others are there may still be on its way: a tick with one is archived only
//!   once the feed has published the next, so that nobody can make a gap of a
//!   price by being quick.
//! - `last_timestamp` is the archive's head. The venue never processes a tick
//!   after it, and every tick up to it is settled for good: a price that can
//!   never change, or a gap that can never be filled. Every caller sees the
//!   same series, whenever they read it.
//! - **If the feed fails**, the archive waits for it. A feed that does not
//!   answer, says it has published what is still to come, or no longer has the
//!   base, resolution and decimals it began with, gives no prices and makes no
//!   gaps. The archive waits [`GIVE_UP_SECS`], longer than the feed keeps its
//!   prices. A tick older than that becomes a gap without asking the feed, so
//!   not even one that breaks every call to it can stop the archive: in the
//!   end it always goes on, and nobody is left with a position that can never
//!   be closed because a feed is gone.
//!
//! The feed is trusted for what it publishes, as any oracle is. A caller can
//! only make the archive copy the feed, never choose a value.

#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Env, Map, Symbol, Vec,
};

/// Ticks per archive entry.
pub const CHUNK_TICKS: u64 = 32;
/// Largest number of records `prices_range` returns.
pub const MAX_RANGE: u32 = 32;
/// Most assets one adapter archives.
pub const MAX_ASSETS: u32 = 8;
/// Most ticks one `record` call archives.
pub const MAX_RECORD_TICKS: u32 = 32;
/// How long the archive waits for a price after its window ended. Reflector
/// keeps about a day, so nothing it still has is given up.
pub const GIVE_UP_SECS: u64 = 2 * 86_400;
/// Bump entries once their TTL falls below ~30 days (5 s ledgers).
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
    fn base(env: Env) -> Asset;
    fn resolution(env: Env) -> u32;
    fn decimals(env: Env) -> u32;
    fn last_timestamp(env: Env) -> u64;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The source reports a resolution of zero, more than 38 decimals, or
    /// has published nothing yet, or something for a time to come.
    InvalidSource = 1,
    /// A time that is not a multiple of the resolution.
    Unaligned = 2,
    /// More than `MAX_ASSETS` assets.
    TooManyAssets = 3,
    /// No assets to archive.
    NoAssets = 4,
    /// Internal arithmetic or bookkeeping that cannot fail did.
    Internal = 5,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Source,
    Base,
    Resolution,
    Decimals,
    Assets,
    /// Last archived tick; every tick up to it is settled.
    Head,
    /// Archived prices of ticks `[k * CHUNK_TICKS, (k + 1) * CHUNK_TICKS)`
    /// (counted in ticks since the epoch); 0 means no price (a gap).
    Chunk(Asset, u64),
}

/// Emitted by each `record` call that archives ticks.
#[contractevent(topics = ["archived"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Archived {
    /// First and last tick archived by the call.
    pub from: u64,
    pub to: u64,
    /// Prices stored; the rest of the ticks x assets are gaps.
    pub prices: u32,
}

#[contract]
pub struct ReflectorAdapter;

#[contractimpl]
impl ReflectorAdapter {
    /// Wrap `source` for `assets`. The archive starts with the window after
    /// the source's latest price: earlier ticks are never served.
    pub fn __constructor(env: Env, source: Address, assets: Vec<Asset>) {
        if assets.is_empty() {
            panic_with_error!(&env, Error::NoAssets);
        }
        if assets.len() > MAX_ASSETS {
            panic_with_error!(&env, Error::TooManyAssets);
        }
        let src = SourceClient::new(&env, &source);
        let resolution = src.resolution();
        let decimals = src.decimals();
        if resolution == 0 || decimals > 38 {
            panic_with_error!(&env, Error::InvalidSource);
        }
        let res = u64::from(resolution);
        let published = src.last_timestamp();
        // The window of its latest price began one tick before.
        let head = (published / res * res).saturating_sub(res);
        // An archive must start where the feed has history, not at time 0.
        if head == 0 || published > env.ledger().timestamp() {
            panic_with_error!(&env, Error::InvalidSource);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Source, &source);
        s.set(&DataKey::Base, &src.base());
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Assets, &assets);
        s.set(&DataKey::Head, &head);
        s.extend_ttl(BUMP_THRESHOLD, env.storage().max_ttl());
    }

    /// The feed this adapter archives.
    pub fn source(env: Env) -> Address {
        read_source(&env)
    }

    /// The asset prices are quoted in, as the feed reports it (SEP-40).
    pub fn base(env: Env) -> Asset {
        env.storage()
            .instance()
            .get(&DataKey::Base)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Internal))
    }

    /// The assets it archives (SEP-40).
    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage()
            .instance()
            .get(&DataKey::Assets)
            .unwrap_or_else(|| Vec::new(&env))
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

    /// Latest archived tick (SEP-40): every tick up to it is settled.
    pub fn last_timestamp(env: Env) -> u64 {
        read_head(&env)
    }

    /// Archived price of `asset` at tick `timestamp` (SEP-40): the average of
    /// the window that starts there. `None` for a gap, an unaligned time or a
    /// tick not archived yet.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let res = u64::from(read_resolution(&env));
        if !timestamp.is_multiple_of(res) || timestamp > read_head(&env) {
            return None;
        }
        archived(&env, &asset, timestamp, res)
    }

    /// Price at the archive's head (SEP-40).
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let res = u64::from(read_resolution(&env));
        archived(&env, &asset, read_head(&env), res)
    }

    /// Prices of the last `records` archived ticks (at most [`MAX_RANGE`]),
    /// newest first (SEP-40). Gaps are left out, so the list can be shorter;
    /// `None` if none of these ticks has a price.
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let res = u64::from(read_resolution(&env));
        let n = u64::from(records.min(MAX_RANGE));
        let back = n.saturating_sub(1).checked_mul(res)?;
        // Both ends are aligned, as the head is.
        let from = read_head(&env).checked_sub(back)?;
        let mut out = Vec::new(&env);
        for pd in Self::prices_range(env.clone(), asset, from, n as u32)
            .iter()
            .flatten()
        {
            out.push_front(pd);
        }
        (!out.is_empty()).then_some(out)
    }

    /// Prices of ticks `from, from + res, ...`, at most `n` (and at most
    /// [`MAX_RANGE`]) of them, stopping at the archive's head: a shorter list
    /// means the rest is not archived yet. `None` entries are gaps.
    pub fn prices_range(env: Env, asset: Asset, from: u64, n: u32) -> Vec<Option<PriceData>> {
        let res = u64::from(read_resolution(&env));
        let head = read_head(&env);
        let mut out = Vec::new(&env);
        let mut chunk: Option<(u64, Option<Vec<i128>>)> = None;
        for i in 0..n.min(MAX_RANGE) {
            let Some(t) = u64::from(i)
                .checked_mul(res)
                .and_then(|d| from.checked_add(d))
            else {
                break;
            };
            if t > head {
                break;
            }
            if !t.is_multiple_of(res) {
                out.push_back(None);
                continue;
            }
            let (k, slot) = chunk_slot(t, res);
            if chunk.as_ref().is_none_or(|(ck, _)| *ck != k) {
                chunk = Some((k, read_chunk(&env, &asset, k)));
            }
            let price = chunk
                .as_ref()
                .and_then(|(_, c)| c.as_ref())
                .and_then(|c| c.get(slot))
                .filter(|p| *p > 0);
            out.push_back(price.map(|price| PriceData {
                price,
                timestamp: t,
            }));
        }
        out
    }

    /// Archive up to `n` (at most [`MAX_RECORD_TICKS`]) ticks after the head,
    /// in order, stopping where the source has not published yet, may still
    /// have a price to come, or does not answer. Ticks it did not give within
    /// [`GIVE_UP_SECS`] are gaps; a call
    /// that writes such gaps writes nothing else. Anyone may call it. Returns
    /// how many ticks were archived.
    pub fn record(env: Env, n: u32) -> u32 {
        let res = u64::from(read_resolution(&env));
        let head = read_head(&env);
        let now = env.ledger().timestamp();
        // The end of the window of tick `t` is the source's time for its price.
        let given_up = |t: u64| now >= t.saturating_add(res).saturating_add(GIVE_UP_SECS);
        let giving_up = given_up(head.saturating_add(res));
        let src = SourceClient::new(&env, &read_source(&env));
        let published = if giving_up {
            None
        } else {
            published(&env, &src)
        };
        let assets = Self::assets(env.clone());
        let mut chunks: Map<(u32, u64), Vec<i128>> = Map::new(&env);
        let mut t = head;
        let mut ticks = 0u32;
        let mut prices = 0u32;
        while ticks < n.min(MAX_RECORD_TICKS) {
            let Some(next) = t.checked_add(res) else {
                break;
            };
            let Some(end) = next.checked_add(res) else {
                break;
            };
            let mut found = [None; MAX_ASSETS as usize];
            let mut settled = giving_up && given_up(next);
            if let Some(latest) = published.filter(|p| end <= *p) {
                let (mut answered, mut missing) = (false, false);
                for (asset, price) in assets.iter().zip(found.iter_mut()) {
                    let answer = ask(&src, &asset, end);
                    answered |= answer.is_some();
                    *price = answer.flatten();
                    missing |= price.is_none();
                }
                // If every call fails it is the source that does, and it is
                // waited for. One asset that fails or has no price is a gap,
                // once the source has gone on without it.
                settled = answered && (!missing || end.saturating_add(res) <= latest);
            }
            if !settled {
                break;
            }
            let (k, slot) = chunk_slot(next, res);
            for ((i, asset), price) in assets.iter().enumerate().zip(found) {
                let Some(price) = price else {
                    continue;
                };
                let key = (i as u32, k);
                let mut c = match chunks.get(key) {
                    Some(c) => c,
                    None => read_chunk(&env, &asset, k).unwrap_or_else(|| empty_chunk(&env)),
                };
                c.set(slot, price);
                chunks.set(key, c);
                prices += 1;
            }
            t = next;
            ticks += 1;
        }
        if ticks == 0 {
            return 0;
        }
        let p = env.storage().persistent();
        for ((i, k), c) in chunks.iter() {
            let key = DataKey::Chunk(
                assets
                    .get(i)
                    .unwrap_or_else(|| panic_with_error!(&env, Error::Internal)),
                k,
            );
            p.set(&key, &c);
            p.extend_ttl(&key, BUMP_THRESHOLD, env.storage().max_ttl());
        }
        let s = env.storage().instance();
        s.set(&DataKey::Head, &t);
        s.extend_ttl(BUMP_THRESHOLD, env.storage().max_ttl());
        Archived {
            from: head
                .checked_add(res)
                .unwrap_or_else(|| panic_with_error!(&env, Error::Internal)),
            to: t,
            prices,
        }
        .publish(&env);
        ticks
    }
}

/// The source's latest tick; `None` if it does not answer, is no longer the
/// feed the archive began with, or says it has prices of a time to come.
fn published(env: &Env, src: &SourceClient) -> Option<u64> {
    let s = env.storage().instance();
    let base: Asset = s.get(&DataKey::Base)?;
    let resolution: u32 = s.get(&DataKey::Resolution)?;
    let decimals: u32 = s.get(&DataKey::Decimals)?;
    let same = src.try_base().ok()?.ok()? == base
        && src.try_resolution().ok()?.ok()? == resolution
        && src.try_decimals().ok()?.ok()? == decimals;
    if !same {
        return None;
    }
    let latest = src.try_last_timestamp().ok()?.ok()?;
    (latest <= env.ledger().timestamp()).then_some(latest)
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

fn read_head(env: &Env) -> u64 {
    env.storage().instance().get(&DataKey::Head).unwrap_or(0)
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

/// The source's answer for exactly its tick `end`: a price, or none. `None`
/// if the call failed.
fn ask(src: &SourceClient, asset: &Asset, end: u64) -> Option<Option<i128>> {
    let answer = src.try_price(asset, &end).ok()?.ok()?;
    Some(
        answer
            .filter(|pd| pd.timestamp == end && pd.price > 0)
            .map(|pd| pd.price),
    )
}

#[cfg(test)]
mod test;
