extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Event as _,
};

const RES: u32 = 10;
const START: u64 = 1_765_000_003; // deliberately not aligned

struct Setup {
    env: Env,
    admin: Address,
    id: Address,
}

impl Setup {
    fn new() -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(START);
        let admin = Address::generate(&env);
        let id = env.register(DemoOracle, (admin.clone(), usd(), 14u32, RES));
        Setup { env, admin, id }
    }

    fn client(&self) -> DemoOracleClient<'_> {
        DemoOracleClient::new(&self.env, &self.id)
    }

    fn set_time(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }
}

fn usd() -> Asset {
    Asset::Other(symbol_short!("USD"))
}
fn btc() -> Asset {
    Asset::Other(symbol_short!("BTC"))
}
fn eth() -> Asset {
    Asset::Other(symbol_short!("ETH"))
}

fn series(env: &Env, from: i128, n: u32) -> Vec<i128> {
    let mut v = Vec::new(env);
    for i in 0..n {
        v.push_back(from + i128::from(i));
    }
    v
}

/// Independent re-implementation of the hash chain, as a verifier would do it.
fn expected_hash(env: &Env, loads: &[(Asset, u32, Vec<i128>)]) -> BytesN<32> {
    let mut h = [0u8; 32];
    for (asset, chunk, prices) in loads {
        let mut b = Bytes::from_array(env, &h);
        b.append(&asset.clone().to_xdr(env));
        b.append(&Bytes::from_array(env, &chunk.to_be_bytes()));
        b.append(&prices.clone().to_xdr(env));
        h = env.crypto().sha256(&b).to_array();
    }
    BytesN::from_array(env, &h)
}

#[test]
fn constructor_stores_config() {
    let s = Setup::new();
    let c = s.client();
    assert_eq!(c.base(), usd());
    assert_eq!(c.decimals(), 14);
    assert_eq!(c.resolution(), RES);
    assert_eq!(c.assets().len(), 0);
    assert_eq!(c.admin(), Some(s.admin.clone()));
    assert_eq!(c.t0(), None);
    assert_eq!(c.last_timestamp(), 0);
    assert_eq!(c.series_hash(), BytesN::from_array(&s.env, &[0u8; 32]));
}

#[test]
#[should_panic]
fn constructor_rejects_zero_resolution() {
    let env = Env::default();
    let admin = Address::generate(&env);
    env.register(DemoOracle, (admin, usd(), 14u32, 0u32));
}

#[test]
fn load_requires_admin_auth() {
    let s = Setup::new();
    let c = s.client();
    // No auth mocked: the call must fail.
    assert!(c.try_load(&btc(), &0, &series(&s.env, 1, 3)).is_err());

    s.env.mock_all_auths();
    c.load(&btc(), &0, &series(&s.env, 1, 3));
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.admin);
}

#[test]
fn load_validates_prices_and_chunks() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    let env = &s.env;

    assert_eq!(
        c.try_load(&btc(), &0, &vec![env, 5, 0, 7]),
        Err(Ok(Error::NonPositivePrice))
    );
    assert_eq!(
        c.try_load(&btc(), &0, &vec![env, -1]),
        Err(Ok(Error::NonPositivePrice))
    );
    assert_eq!(
        c.try_load(&btc(), &0, &Vec::new(env)),
        Err(Ok(Error::BadChunkSize))
    );
    assert_eq!(
        c.try_load(&btc(), &0, &series(env, 1, CHUNK + 1)),
        Err(Ok(Error::BadChunkSize))
    );
    // Chunks must start at 0 and come in order.
    assert_eq!(
        c.try_load(&btc(), &1, &series(env, 1, 3)),
        Err(Ok(Error::ChunkOutOfOrder))
    );
    c.load(&btc(), &0, &series(env, 1, CHUNK));
    assert_eq!(
        c.try_load(&btc(), &0, &series(env, 1, 3)),
        Err(Ok(Error::ChunkOutOfOrder))
    );
    c.load(&btc(), &1, &series(env, 1000, 3));
    // A short chunk ends the series: no chunk may follow it.
    assert_eq!(
        c.try_load(&btc(), &2, &series(env, 1, 3)),
        Err(Ok(Error::ChunkOutOfOrder))
    );
    assert_eq!(c.series_len(&btc()), CHUNK + 3);
    assert_eq!(c.assets(), vec![env, btc()]);
}

#[test]
fn seal_checks_series_and_removes_admin() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();

    assert_eq!(c.try_seal(), Err(Ok(Error::NoAssets)));
    c.load(&btc(), &0, &series(&s.env, 1, 1));
    assert_eq!(c.try_seal(), Err(Ok(Error::SeriesTooShort)));

    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &series(&s.env, 1, 4));
    c.seal();
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.admin);

    let t0 = START - START % u64::from(RES);
    assert_eq!(c.t0(), Some(t0));
    assert_eq!(c.admin(), None);
    assert_eq!(c.try_seal(), Err(Ok(Error::Sealed)));
    assert_eq!(
        c.try_load(&btc(), &0, &series(&s.env, 1, 2)),
        Err(Ok(Error::Sealed))
    );
    assert_eq!(
        c.try_load(&eth(), &0, &series(&s.env, 1, 2)),
        Err(Ok(Error::Sealed))
    );
}

#[test]
fn seal_emits_event_with_hash() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &series(&s.env, 1, 4));
    // Sealing freezes the hash; read it first so seal is the last invocation.
    let hash = c.series_hash();
    c.seal();
    let expected = SeriesSealed {
        t0: START - START % u64::from(RES),
        hash,
    };
    assert_eq!(
        s.env.events().all(),
        std::vec![expected.to_xdr(&s.env, &s.id)]
    );
}

#[test]
fn hash_chain_matches_independent_computation() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    let env = &s.env;
    let loads = [
        (btc(), 0u32, series(env, 100, CHUNK)),
        (eth(), 0u32, series(env, 7, 5)),
        (btc(), 1u32, series(env, 300, 2)),
    ];
    for (i, (a, ch, p)) in loads.iter().enumerate() {
        c.load(a, ch, p);
        assert_eq!(c.series_hash(), expected_hash(env, &loads[..=i]));
    }
    // The same data in a different order gives a different hash.
    let reordered = [loads[1].clone(), loads[0].clone(), loads[2].clone()];
    assert_ne!(expected_hash(env, &reordered), c.series_hash());
}

#[test]
fn no_prices_before_seal() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &series(&s.env, 1, 4));
    assert_eq!(c.price(&btc(), &START), None);
    assert_eq!(c.lastprice(&btc()), None);
    assert_eq!(c.prices(&btc(), &5), None);
}

/// Oracle with `prices` loaded for BTC and sealed. Returns the setup and t0.
fn sealed_setup(prices: &[i128]) -> (Setup, u64) {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    let mut v = Vec::new(&s.env);
    for p in prices {
        v.push_back(*p);
    }
    c.load(&btc(), &0, &v);
    c.seal();
    let t0 = c.t0().unwrap();
    (s, t0)
}

#[test]
fn price_plays_the_series_ping_pong() {
    let (s, t0) = sealed_setup(&[10, 20, 30, 40]);
    let c = s.client();
    let res = u64::from(RES);
    s.set_time(t0 + 20 * res);
    // n = 4, period 6: 10 20 30 40 30 20 | 10 20 ...
    let expected = [10, 20, 30, 40, 30, 20, 10, 20, 30, 40, 30, 20, 10];
    for (k, want) in expected.iter().enumerate() {
        let ts = t0 + k as u64 * res;
        assert_eq!(
            c.price(&btc(), &ts),
            Some(PriceData {
                price: *want,
                timestamp: ts
            })
        );
    }
}

#[test]
fn price_aligns_and_refuses_past_and_future() {
    let (s, t0) = sealed_setup(&[1, 2, 3, 4]);
    let c = s.client();
    let res = u64::from(RES);

    s.set_time(t0 + 3 * res + 7);
    // Inside a tick: aligned down.
    assert_eq!(
        c.price(&btc(), &(t0 + res + 9)),
        Some(PriceData {
            price: 2,
            timestamp: t0 + res
        })
    );
    // Before t0 and after now: nothing.
    assert_eq!(c.price(&btc(), &(t0 - 1)), None);
    assert_eq!(c.price(&btc(), &(t0 + 3 * res + 8)), None);
    // Unknown asset: nothing.
    assert_eq!(c.price(&eth(), &t0), None);
    // lastprice is the price at now.
    assert_eq!(
        c.lastprice(&btc()),
        Some(PriceData {
            price: 4,
            timestamp: t0 + 3 * res
        })
    );
    assert_eq!(c.last_timestamp(), t0 + 3 * res);
}

#[test]
fn price_crosses_chunks() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &series(&s.env, 1, CHUNK));
    c.load(&btc(), &1, &series(&s.env, 1 + i128::from(CHUNK), 50));
    c.seal();
    let t0 = c.t0().unwrap();
    let res = u64::from(RES);
    s.set_time(t0 + 1_000 * res);
    for k in [0u64, 199, 200, 249] {
        let ts = t0 + k * res;
        assert_eq!(c.price(&btc(), &ts).unwrap().price, 1 + i128::from(k));
    }
    // n = 250, period 498: k = 250 plays index 248 on the way back.
    assert_eq!(c.price(&btc(), &(t0 + 250 * res)).unwrap().price, 249);
}

#[test]
fn prices_newest_first_and_bounded() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &vec![&s.env, 10i128, 20, 30, 40]);
    c.seal();
    let t0 = c.t0().unwrap();
    let res = u64::from(RES);

    s.set_time(t0 + 2 * res + 1);
    let got = c.prices(&btc(), &2).unwrap();
    assert_eq!(
        got,
        vec![
            &s.env,
            PriceData {
                price: 30,
                timestamp: t0 + 2 * res
            },
            PriceData {
                price: 20,
                timestamp: t0 + res
            },
        ]
    );
    // Never before t0.
    assert_eq!(c.prices(&btc(), &50).unwrap().len(), 3);
    assert_eq!(c.prices(&eth(), &2), None);

    // Capped at MAX_RANGE.
    s.set_time(t0 + 10_000 * res);
    assert_eq!(c.prices(&btc(), &1_000).unwrap().len(), MAX_RANGE);
}

#[test]
fn prices_range_returns_one_slot_per_tick() {
    let s = Setup::new();
    s.env.mock_all_auths();
    let c = s.client();
    c.load(&btc(), &0, &vec![&s.env, 10i128, 20, 30, 40]);
    c.seal();
    let t0 = c.t0().unwrap();
    let res = u64::from(RES);
    s.set_time(t0 + 2 * res);

    let got = c.prices_range(&btc(), &(t0 - res), &5);
    assert_eq!(
        got,
        vec![
            &s.env,
            None,
            Some(PriceData {
                price: 10,
                timestamp: t0
            }),
            Some(PriceData {
                price: 20,
                timestamp: t0 + res
            }),
            Some(PriceData {
                price: 30,
                timestamp: t0 + 2 * res
            }),
            None,
        ]
    );
    assert_eq!(
        c.try_prices_range(&btc(), &t0, &(MAX_RANGE + 1)),
        Err(Ok(Error::RangeTooLarge))
    );
    assert_eq!(c.prices_range(&btc(), &t0, &0).len(), 0);
    // Overflowing timestamps are simply empty slots.
    assert_eq!(
        c.prices_range(&btc(), &(u64::MAX - 5), &3),
        vec![&s.env, None, None, None]
    );
}

#[test]
fn extend_ttl_needs_no_auth_and_keeps_data() {
    let (s, t0) = sealed_setup(&[5, 6]);
    let c = s.client();
    c.extend_ttl();
    assert_eq!(c.price(&btc(), &t0).unwrap().price, 5);
}
