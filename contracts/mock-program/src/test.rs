extern crate std;

use super::*;
use demo_oracle::{Asset as OracleAsset, DemoOracle, DemoOracleClient};
use prop_challenge::{
    Asset as PAsset, Limits as PLimits, MarketSpec as PMarketSpec, Product, PropChallenge,
    PropChallengeClient, Rules,
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    vec,
};
use venue::{Asset, OpenReq, OrderReq, Side, Venue};

const RES: u64 = 10;
const START_TIME: u64 = 1_765_000_000;
const P: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const TOKEN: i128 = 10_000_000;

struct Setup {
    env: Env,
    venue: Address,
    program: Address,
    competition: Address,
    trader: Address,
}

fn limits() -> Limits {
    Limits {
        start: 1_000 * TOKEN,
        daily_bps: 300,
        trail_bps: 200,
        fee_ppm: 450,
        max_positions: 5,
        max_fill_delay_ticks: 3,
        idle_secs: 30 * 86_400,
    }
}

impl Setup {
    /// One oracle and one venue; prop-challenge (one product) and the
    /// competition on top, with the same markets and limits.
    fn new(btc: &[i128]) -> Self {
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
        let mut v = Vec::new(&env);
        for px in btc {
            v.push_back(*px);
        }
        oc.load(&OracleAsset::Other(symbol_short!("BTC")), &0, &v);
        oc.seal();

        let venue = env.register(Venue, ());
        let token = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let program = env.register(PropChallenge, (admin.clone(), venue.clone(), token.clone()));
        let l = limits();
        let product = Product {
            name: symbol_short!("sprint"),
            oracle: oracle.clone(),
            finality_lag: 0,
            markets: vec![
                &env,
                PMarketSpec {
                    asset: PAsset::Other(symbol_short!("BTC")),
                    leverage: 5,
                },
            ],
            limits: PLimits {
                start: l.start,
                daily_bps: l.daily_bps,
                trail_bps: l.trail_bps,
                fee_ppm: l.fee_ppm,
                max_positions: l.max_positions,
                max_fill_delay_ticks: l.max_fill_delay_ticks,
                idle_secs: l.idle_secs,
            },
            rules: Rules {
                p1_bps: 100,
                p2_bps: 200,
                split_bps: 8_000,
                cap_bps: 100,
                buffer_bps: 100,
                claim_gap_secs: 0,
            },
            fee: 10 * TOKEN,
        };
        let pc = PropChallengeClient::new(&env, &program);
        pc.add_product(&product, &true);
        let mint = StellarAssetClient::new(&env, &token);
        mint.mint(&admin, &(1_000 * TOKEN));
        pc.fund_vault(&admin, &(1_000 * TOKEN));
        let trader = Address::generate(&env);
        mint.mint(&trader, &(100 * TOKEN));

        let markets = vec![
            &env,
            MarketSpec {
                asset: Asset::Other(symbol_short!("BTC")),
                leverage: 5,
            },
        ];
        let competition = env.register(Competition, (venue.clone(), oracle, markets, limits()));
        Setup {
            env,
            venue,
            program,
            competition,
            trader,
        }
    }

    fn venue(&self) -> VenueClient<'_> {
        VenueClient::new(&self.env, &self.venue)
    }
    fn program(&self) -> PropChallengeClient<'_> {
        PropChallengeClient::new(&self.env, &self.program)
    }
    fn competition(&self) -> CompetitionClient<'_> {
        CompetitionClient::new(&self.env, &self.competition)
    }
    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }
}

/// `n` prices from 100, changing by `step_bps` per tick.
fn path(step_bps: i128, n: usize) -> std::vec::Vec<i128> {
    let mut px = 100 * P;
    (0..n)
        .map(|_| {
            let out = px;
            px += px * step_bps / 10_000;
            out
        })
        .collect()
}

#[test]
fn a_second_program_gets_the_same_engine_on_the_same_venue() {
    let s = Setup::new(&path(50, 100));
    let v = s.venue();
    let challenge = s.program().join(&s.trader, &0);
    let a = s.program().challenge(&challenge).account;
    let b = s.competition().enter(&s.trader);
    assert_ne!(a, b);
    assert_eq!(v.info(&a).manager, s.program);
    assert_eq!(v.info(&b).manager, s.competition);

    // The trader places the same orders on both, at the same times, straight
    // on the venue: no program is involved in trading.
    let buy = OrderReq::Open(OpenReq {
        market: 0,
        side: Side::Long,
        notional: 2_000 * TOKEN,
    });
    let pa = v.place(&s.trader, &a, &buy);
    let pb = v.place(&s.trader, &b, &buy);
    assert_eq!(pa.active_from, pb.active_from);
    s.at(START_TIME + 5 * RES + 1);
    v.place(&s.trader, &a, &OrderReq::Close(pa.order));
    v.place(&s.trader, &b, &OrderReq::Close(pb.order));
    s.at(START_TIME + 8 * RES);
    v.advance(&a, &u64::MAX);
    v.advance(&b, &u64::MAX);

    // Same engine, same outcome, whichever program opened the account.
    let (sa, sb) = (v.state(&a), v.state(&b));
    assert_eq!(sa, sb);
    assert!(sa.positions.is_empty() && sa.balance > 1_000 * TOKEN);
    assert_eq!(s.competition().score(&b), sb.balance);
}

#[test]
fn programs_cannot_reach_each_others_accounts() {
    // BTC falls 1 % per tick: a 4x long halts.
    let s = Setup::new(&path(-100, 100));
    let v = s.venue();
    let challenge = s.program().join(&s.trader, &0);
    let a = s.program().challenge(&challenge).account;
    let b = s.competition().enter(&s.trader);

    // The competition does not score prop-challenge's account, and
    // prop-challenge does not list the competition's account.
    assert_eq!(s.competition().try_score(&a), Err(Ok(Error::NotOurs)));
    assert_eq!(
        s.program().challenges_of(&s.trader),
        vec![&s.env, challenge]
    );
    assert_eq!(s.competition().entries(), vec![&s.env, b]);

    // The competition account halts; prop-challenge's challenge and vault
    // do not notice.
    let vault = s.program().vault();
    v.place(
        &s.trader,
        &b,
        &OrderReq::Open(OpenReq {
            market: 0,
            side: Side::Long,
            notional: 4_000 * TOKEN,
        }),
    );
    s.at(START_TIME + 10 * RES);
    v.advance(&b, &u64::MAX);
    let halted = v.state(&b);
    assert_eq!(halted.status, Status::Halted);
    assert!(halted.balance > 0);
    assert_eq!(s.competition().score(&b), 0, "a halt leaves no score");
    assert_eq!(v.state(&a).status, Status::Active);
    assert_eq!(s.program().vault(), vault);
    assert_eq!(
        s.program().challenge(&challenge).stage,
        prop_challenge::Stage::Phase1
    );
    // Recording a halt is for the program's own challenges only.
    assert!(s.program().try_release(&(challenge + 1)).is_err());
}
