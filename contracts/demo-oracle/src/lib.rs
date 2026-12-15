//! Demo oracle: a sealed, replayed price series behind a SEP-40 subset.
//!
//! Lifecycle:
//! 1. Deploy with an admin, base asset, decimals and resolution (seconds per tick).
//! 2. The admin `load`s each asset's series in chunks of at most [`CHUNK`]
//!    prices, strictly in order. Every load extends a running hash chain:
//!    `h = sha256(h || xdr(asset) || be32(chunk) || xdr(prices))`, starting
//!    from 32 zero bytes. Anyone can recompute it from the published series.
//! 3. `seal()` fixes `t0` (the current time, aligned to the resolution),
//!    freezes the hash and removes the admin. After that no one can change
//!    the series.
//!
//! Reads: the tick at `t0 + k * resolution` returns series index `k`, played
//! forward and backward (ping-pong) so the path never jumps when it wraps.
//! There are no prices before `t0` and none from the future.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    xdr::ToXdr, Address, Bytes, BytesN, Env, Symbol, Vec,
};

/// Largest number of prices in one `load` chunk.
pub const CHUNK: u32 = 200;
/// Largest number of records `prices` and `prices_range` return.
pub const MAX_RANGE: u32 = 200;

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

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Constructor arguments are out of range.
    InvalidConfig = 1,
    /// The series is sealed; nothing can be loaded or sealed again.
    Sealed = 2,
    /// The chunk index is not the next one for this asset, or the previous chunk was short.
    ChunkOutOfOrder = 3,
    /// A chunk must hold between 1 and `CHUNK` prices.
    BadChunkSize = 4,
    /// Every price must be greater than zero.
    NonPositivePrice = 5,
    /// Every loaded asset needs at least two prices before sealing.
    SeriesTooShort = 6,
    /// Nothing was loaded.
    NoAssets = 7,
    /// More than `MAX_RANGE` records were requested.
    RangeTooLarge = 8,
    /// A counter would overflow.
    Overflow = 9,
    /// Storage the constructor writes is missing; cannot happen.
    Internal = 10,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Base,
    Decimals,
    Resolution,
    Assets,
    Hash,
    /// Present only once sealed.
    T0,
    Len(Asset),
    Chunk(Asset, u32),
}

/// Emitted for every loaded chunk.
#[contractevent(topics = ["loaded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loaded {
    #[topic]
    pub asset: Asset,
    pub chunk: u32,
    pub count: u32,
    pub hash: BytesN<32>,
}

/// Emitted once, when the series is sealed.
#[contractevent(topics = ["sealed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeriesSealed {
    pub t0: u64,
    pub hash: BytesN<32>,
}

#[contract]
pub struct DemoOracle;

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(env: Env, admin: Address, base: Asset, decimals: u32, resolution: u32) {
        if resolution == 0 || decimals > 38 {
            panic_with_error!(&env, Error::InvalidConfig);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Base, &base);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Assets, &Vec::<Asset>::new(&env));
        s.set(&DataKey::Hash, &BytesN::from_array(&env, &[0u8; 32]));
    }

    /// Append chunk `chunk` of `asset`'s series. Admin only, before `seal`.
    pub fn load(env: Env, asset: Asset, chunk: u32, prices: Vec<i128>) -> Result<(), Error> {
        let admin = read_admin(&env)?;
        admin.require_auth();

        let n = prices.len();
        if n == 0 || n > CHUNK {
            return Err(Error::BadChunkSize);
        }
        if prices.iter().any(|p| p <= 0) {
            return Err(Error::NonPositivePrice);
        }
        let len = read_series_len(&env, &asset);
        if !len.is_multiple_of(CHUNK) || chunk != len / CHUNK {
            return Err(Error::ChunkOutOfOrder);
        }

        let inst = env.storage().instance();
        if len == 0 {
            let mut assets: Vec<Asset> = inst.get(&DataKey::Assets).unwrap_or(Vec::new(&env));
            assets.push_back(asset.clone());
            inst.set(&DataKey::Assets, &assets);
        }
        let new_len = len.checked_add(n).ok_or(Error::Overflow)?;
        inst.set(&DataKey::Len(asset.clone()), &new_len);

        let key = DataKey::Chunk(asset.clone(), chunk);
        let persistent = env.storage().persistent();
        persistent.set(&key, &prices);
        let ttl = env.storage().max_ttl();
        persistent.extend_ttl(&key, ttl, ttl);

        let hash = chain(&env, &current_hash(&env), &asset, chunk, &prices);
        inst.set(&DataKey::Hash, &hash);

        Loaded {
            asset,
            chunk,
            count: n,
            hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Fix `t0`, freeze the hash and remove the admin. Admin only, once.
    pub fn seal(env: Env) -> Result<(), Error> {
        let admin = read_admin(&env)?;
        admin.require_auth();

        let assets = Self::assets(env.clone());
        if assets.is_empty() {
            return Err(Error::NoAssets);
        }
        if assets.iter().any(|a| read_series_len(&env, &a) < 2) {
            return Err(Error::SeriesTooShort);
        }

        let res = u64::from(read_resolution(&env));
        let now = env.ledger().timestamp();
        let t0 = now - now % res;
        let inst = env.storage().instance();
        inst.set(&DataKey::T0, &t0);
        inst.remove(&DataKey::Admin);
        let ttl = env.storage().max_ttl();
        inst.extend_ttl(ttl, ttl);

        SeriesSealed {
            t0,
            hash: current_hash(&env),
        }
        .publish(&env);
        Ok(())
    }

    /// Extend the TTL of the instance and every series chunk. Anyone may call it.
    pub fn extend_ttl(env: Env) {
        let ttl = env.storage().max_ttl();
        env.storage().instance().extend_ttl(ttl, ttl);
        let persistent = env.storage().persistent();
        for asset in Self::assets(env.clone()).iter() {
            let chunks = read_series_len(&env, &asset).div_ceil(CHUNK);
            for c in 0..chunks {
                persistent.extend_ttl(&DataKey::Chunk(asset.clone(), c), ttl, ttl);
            }
        }
    }

    // ---- SEP-40 subset ----

    pub fn base(env: Env) -> Asset {
        env.storage()
            .instance()
            .get(&DataKey::Base)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Internal))
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage()
            .instance()
            .get(&DataKey::Assets)
            .unwrap_or(Vec::new(&env))
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Decimals)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Internal))
    }

    pub fn resolution(env: Env) -> u32 {
        read_resolution(&env)
    }

    /// Latest tick that has a price: now aligned down. `0` before sealing.
    pub fn last_timestamp(env: Env) -> u64 {
        match read_t0(&env) {
            Some(_) => aligned_now(&env),
            None => 0,
        }
    }

    /// Price at the tick containing `timestamp`.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        lookup(&env, &asset, timestamp)
    }

    /// Price at the latest tick.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let now = env.ledger().timestamp();
        lookup(&env, &asset, now)
    }

    /// Up to `records` most recent prices, newest first, never before `t0`.
    /// `records` is capped at [`MAX_RANGE`].
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let t0 = read_t0(&env)?;
        if read_series_len(&env, &asset) == 0 {
            return None;
        }
        let res = u64::from(read_resolution(&env));
        let mut out = Vec::new(&env);
        let mut ts = aligned_now(&env);
        while out.len() < records.min(MAX_RANGE) {
            out.push_back(lookup(&env, &asset, ts)?);
            // ts and t0 are both aligned, so ts > t0 implies ts - res >= t0.
            if ts <= t0 {
                break;
            }
            ts -= res;
        }
        Some(out)
    }

    // ---- Extensions ----

    /// Prices at `from + j * resolution` for `j in 0..n`, oldest first.
    /// A tick with no price (before `t0`, in the future, unknown asset) is `None`.
    pub fn prices_range(
        env: Env,
        asset: Asset,
        from: u64,
        n: u32,
    ) -> Result<Vec<Option<PriceData>>, Error> {
        if n > MAX_RANGE {
            return Err(Error::RangeTooLarge);
        }
        let res = u64::from(read_resolution(&env));
        let mut out = Vec::new(&env);
        for j in 0..u64::from(n) {
            let px = j
                .checked_mul(res)
                .and_then(|d| from.checked_add(d))
                .and_then(|ts| lookup(&env, &asset, ts));
            out.push_back(px);
        }
        Ok(out)
    }

    /// Running hash of everything loaded; final once sealed.
    pub fn series_hash(env: Env) -> BytesN<32> {
        current_hash(&env)
    }

    /// Number of prices loaded for `asset`.
    pub fn series_len(env: Env, asset: Asset) -> u32 {
        read_series_len(&env, &asset)
    }

    /// Start of the replay, once sealed.
    pub fn t0(env: Env) -> Option<u64> {
        read_t0(&env)
    }

    /// The admin, until sealed.
    pub fn admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Admin)
    }
}

fn read_admin(env: &Env) -> Result<Address, Error> {
    // The admin is removed by `seal`, so a missing admin means sealed.
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(Error::Sealed)
}

fn read_resolution(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::Resolution)
        .unwrap_or_else(|| panic_with_error!(env, Error::Internal))
}

fn read_t0(env: &Env) -> Option<u64> {
    env.storage().instance().get(&DataKey::T0)
}

fn read_series_len(env: &Env, asset: &Asset) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::Len(asset.clone()))
        .unwrap_or(0)
}

fn current_hash(env: &Env) -> BytesN<32> {
    env.storage()
        .instance()
        .get(&DataKey::Hash)
        .unwrap_or_else(|| panic_with_error!(env, Error::Internal))
}

fn aligned_now(env: &Env) -> u64 {
    let res = u64::from(read_resolution(env));
    let now = env.ledger().timestamp();
    now - now % res
}

/// `sha256(prev || xdr(asset) || be32(chunk) || xdr(prices))`.
fn chain(
    env: &Env,
    prev: &BytesN<32>,
    asset: &Asset,
    chunk: u32,
    prices: &Vec<i128>,
) -> BytesN<32> {
    let mut b = Bytes::from(prev.clone());
    b.append(&asset.clone().to_xdr(env));
    b.extend_from_array(&chunk.to_be_bytes());
    b.append(&prices.clone().to_xdr(env));
    env.crypto().sha256(&b).to_bytes()
}

/// Series index for tick number `k` of a series of length `n >= 2`, ping-pong.
fn ping_pong(k: u64, n: u64) -> u64 {
    let period = 2 * n - 2;
    let i = k % period;
    if i >= n {
        period - i
    } else {
        i
    }
}

fn lookup(env: &Env, asset: &Asset, ts: u64) -> Option<PriceData> {
    let t0 = read_t0(env)?;
    if ts < t0 || ts > env.ledger().timestamp() {
        return None;
    }
    let n = u64::from(read_series_len(env, asset));
    if n < 2 {
        return None;
    }
    let res = u64::from(read_resolution(env));
    let aligned = ts - ts % res;
    let i = ping_pong((aligned - t0) / res, n);
    // i < n <= u32::MAX, so these casts are lossless.
    let chunk = (i / u64::from(CHUNK)) as u32;
    let idx = (i % u64::from(CHUNK)) as u32;
    let prices: Vec<i128> = env
        .storage()
        .persistent()
        .get(&DataKey::Chunk(asset.clone(), chunk))?;
    Some(PriceData {
        price: prices.get(idx)?,
        timestamp: aligned,
    })
}

#[cfg(test)]
mod test;
