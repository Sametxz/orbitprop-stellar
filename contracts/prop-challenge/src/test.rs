extern crate std;

use super::*;
use demo_oracle::{Asset as OracleAsset, DemoOracle, DemoOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec,
};
use venue::{
    OpenReq, OrderReq, Side as VenueSide, Status as VenueStatus, Venue,
    VenueClient as VenueTestClient,
};

const RES: u64 = 10;
const START_TIME: u64 = 1_765_000_000;
const P: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const TOKEN: i128 = 10_000_000; // 1 token at 7 decimals

struct Setup {
    env: Env,
    admin: Address,
    trader: Address,
    oracle: Address,
    venue: Address,
    token: Address,
    program: Address,
}

impl Setup {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(START_TIME);

        let admin = Address::generate(&env);
        let oracle = env.register(
            DemoOracle,
            (
                admin.clone(),
                OracleAsset::Other(symbol_short!("USD")),
                14u32,
                RES as u32,
            ),
        );
        let oc = DemoOracleClient::new(&env, &oracle);
        for sym in [symbol_short!("BTC"), symbol_short!("ETH")] {
            let mut v = Vec::new(&env);
            for _ in 0..200 {
                v.push_back(100 * P);
            }
            oc.load(&OracleAsset::Other(sym), &0, &v);
        }
        oc.seal();

        let venue = env.register(Venue, ());
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token = sac.address();
        let program = env.register(PropChallenge, (admin.clone(), venue.clone(), token.clone()));

        let trader = Address::generate(&env);
        StellarAssetClient::new(&env, &token).mint(&trader, &(100 * TOKEN));

        Setup {
            env,
            admin,
            trader,
            oracle,
            venue,
            token,
            program,
        }
    }

    fn client(&self) -> PropChallengeClient<'_> {
        PropChallengeClient::new(&self.env, &self.program)
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }

    /// Demo Sprint parameters: account 1000, fee 10.
    fn demo_sprint(&self) -> Product {
        Product {
            name: symbol_short!("sprint"),
            oracle: self.oracle.clone(),
            finality_lag: 0,
            markets: vec![
                &self.env,
                MarketSpec {
                    asset: Asset::Other(symbol_short!("BTC")),
                    leverage: 5,
                },
                MarketSpec {
                    asset: Asset::Other(symbol_short!("ETH")),
                    leverage: 5,
                },
            ],
            limits: Limits {
                start: 1_000 * TOKEN,
                daily_bps: 300,
                trail_bps: 200,
                fee_ppm: 450,
                max_positions: 5,
                max_fill_delay_ticks: 3,
            },
            fee: 10 * TOKEN,
        }
    }
}

#[test]
fn add_product_is_admin_only_and_validated() {
    let s = Setup::new();
    let c = s.client();
    let id = c.add_product(&s.demo_sprint(), &true);
    assert_eq!(id, 0);
    assert_eq!(s.env.auths()[0].0, s.admin);
    let entry = c.product(&0);
    assert_eq!((entry.active, entry.sold), (true, 0));
    assert_eq!(c.products().len(), 1);

    let mut bad = s.demo_sprint();
    bad.fee = 0;
    assert_eq!(
        c.try_add_product(&bad, &true),
        Err(Ok(Error::InvalidProduct))
    );
    let mut bad = s.demo_sprint();
    bad.limits.trail_bps = 10_000;
    assert_eq!(
        c.try_add_product(&bad, &true),
        Err(Ok(Error::InvalidProduct))
    );
    let mut bad = s.demo_sprint();
    bad.limits.start = orbit_core::engine::MAX_START + 1;
    assert_eq!(
        c.try_add_product(&bad, &true),
        Err(Ok(Error::InvalidProduct))
    );
    let mut bad = s.demo_sprint();
    bad.finality_lag = 86_401;
    assert_eq!(
        c.try_add_product(&bad, &true),
        Err(Ok(Error::InvalidProduct))
    );
    let mut bad = s.demo_sprint();
    bad.markets = Vec::new(&s.env);
    assert_eq!(
        c.try_add_product(&bad, &true),
        Err(Ok(Error::InvalidProduct))
    );
}

#[test]
fn join_takes_the_fee_and_opens_a_venue_account() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);

    let account = c.join(&s.trader, &0);
    // The trader authorised join, including the fee transfer under it.
    assert_eq!(s.env.auths()[0].0, s.trader);

    assert_eq!(s.balance(&s.trader), 90 * TOKEN);
    assert_eq!(s.balance(&s.program), 10 * TOKEN);
    assert_eq!(
        c.vault(),
        Vault {
            free: 10 * TOKEN,
            total_fees: 10 * TOKEN
        }
    );
    assert_eq!(c.product(&0).sold, 1);
    let ch = c.challenge(&account);
    assert_eq!(
        (ch.trader, ch.product, ch.fee),
        (s.trader.clone(), 0, 10 * TOKEN)
    );

    // The venue account belongs to the trader and is managed by the program.
    let v = VenueTestClient::new(&s.env, &s.venue);
    let info = v.info(&account);
    assert_eq!(info.owner, s.trader);
    assert_eq!(info.manager, s.program);
    assert_eq!(info.oracle, s.oracle);
    assert_eq!(info.limits.start, 1_000 * TOKEN);
    assert_eq!(info.finality_lag, 0);
    assert_eq!(v.state(&account).status, VenueStatus::Active);

    // The program indexes accounts by trader.
    let second = c.join(&s.trader, &0);
    assert_eq!(
        c.challenges_of(&s.trader),
        soroban_sdk::vec![&s.env, account, second]
    );
    assert_eq!(c.challenges_of(&s.program).len(), 0);
}

#[test]
fn the_trader_trades_on_the_venue_account() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let account = c.join(&s.trader, &0);

    let v = VenueTestClient::new(&s.env, &s.venue);
    let req = OrderReq::Open(OpenReq {
        market: 1,
        side: VenueSide::Short,
        notional: 500 * TOKEN,
    });
    v.place(&s.trader, &account, &req);
    s.env.ledger().set_timestamp(START_TIME + RES);
    let r = v.advance(&account, &u64::MAX);
    assert_eq!(r.fills, 1);
    assert_eq!(v.state(&account).positions.len(), 1);
}

#[test]
fn inactive_or_unknown_products_cannot_be_bought() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &false);
    assert_eq!(c.try_join(&s.trader, &0), Err(Ok(Error::ProductInactive)));
    assert_eq!(c.try_join(&s.trader, &7), Err(Ok(Error::ProductNotFound)));
    c.set_active(&0, &true);
    c.join(&s.trader, &0);
    // Stopping sales does not touch existing challenges.
    c.set_active(&0, &false);
    assert_eq!(c.product(&0).sold, 1);
}

#[test]
fn sold_products_are_frozen() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let mut cheaper = s.demo_sprint();
    cheaper.fee = 5 * TOKEN;
    c.update_product(&0, &cheaper);
    assert_eq!(c.product(&0).product.fee, 5 * TOKEN);

    c.join(&s.trader, &0);
    let mut changed = s.demo_sprint();
    changed.limits.trail_bps = 500;
    assert_eq!(
        c.try_update_product(&0, &changed),
        Err(Ok(Error::ProductLocked))
    );
}

#[test]
fn join_without_funds_fails_and_changes_nothing() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let poor = Address::generate(&s.env);
    assert!(c.try_join(&poor, &0).is_err());
    assert_eq!(c.product(&0).sold, 0);
    assert_eq!(c.vault(), Vault::default());
}

#[test]
fn admin_withdraws_only_free_funds() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    c.join(&s.trader, &0);
    let to = Address::generate(&s.env);
    assert_eq!(
        c.try_withdraw_free(&to, &(11 * TOKEN)),
        Err(Ok(Error::InsufficientFree))
    );
    assert_eq!(c.try_withdraw_free(&to, &0), Err(Ok(Error::InvalidAmount)));
    c.withdraw_free(&to, &(4 * TOKEN));
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.balance(&to), 4 * TOKEN);
    assert_eq!(c.vault().free, 6 * TOKEN);
}

#[test]
fn join_passes_the_product_finality_lag_to_the_venue() {
    let s = Setup::new();
    let c = s.client();
    let mut lagged = s.demo_sprint();
    lagged.finality_lag = 40;
    c.add_product(&lagged, &true);
    let account = c.join(&s.trader, &0);
    let v = VenueTestClient::new(&s.env, &s.venue);
    assert_eq!(v.info(&account).finality_lag, 40);
}
