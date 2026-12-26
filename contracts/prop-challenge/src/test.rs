extern crate std;

use super::*;
use demo_oracle::{Asset as OracleAsset, DemoOracle, DemoOracleClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec,
};
use venue::{
    OpenReq, OrderReq, Side as VenueSide, Status as VenueStatus, Venue,
    VenueClient as VenueTestClient,
};

pub const RES: u64 = 10;
pub const START_TIME: u64 = 1_765_000_000;
pub const P: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
pub const TOKEN: i128 = 10_000_000; // 1 token at 7 decimals
/// Free funds the admin puts in the vault at setup.
pub const SEED: i128 = 1_000 * TOKEN;
/// Its payout cap: 1000 * 10 % * 80 %.
const CAP: i128 = 80 * TOKEN;

pub struct Setup {
    pub env: Env,
    pub admin: Address,
    pub trader: Address,
    pub oracle: Address,
    pub venue: Address,
    pub token: Address,
    pub program: Address,
}

/// `n` prices from 100, changing by `step_bps` per tick.
pub fn path(step_bps: i128, n: usize) -> std::vec::Vec<i128> {
    let mut px = 100 * P;
    (0..n)
        .map(|_| {
            let out = px;
            px += px * step_bps / 10_000;
            out
        })
        .collect()
}

impl Setup {
    pub fn new() -> Self {
        Self::with_btc(&path(0, 200))
    }

    /// BTC follows `btc` from START_TIME; ETH is flat.
    pub fn with_btc(btc: &[i128]) -> Self {
        Self::with_ticks_of(RES, btc)
    }

    /// The same with `res` seconds between prices.
    pub fn with_ticks_of(res: u64, btc: &[i128]) -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.ledger().set_timestamp(START_TIME);

        let admin = Address::generate(&env);
        let oracle = env.register(
            DemoOracle,
            (
                admin.clone(),
                OracleAsset::Other(symbol_short!("USD")),
                14u32,
                res as u32,
            ),
        );
        let oc = DemoOracleClient::new(&env, &oracle);
        for (sym, series) in [
            (symbol_short!("BTC"), btc.to_vec()),
            (symbol_short!("ETH"), path(0, 200)),
        ] {
            let mut v = Vec::new(&env);
            for px in series {
                v.push_back(px);
            }
            oc.load(&OracleAsset::Other(sym), &0, &v);
        }
        oc.seal();

        let venue = env.register(Venue, ());
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let token = sac.address();
        let program = env.register(PropChallenge, (admin.clone(), venue.clone(), token.clone()));

        let trader = Address::generate(&env);
        let mint = StellarAssetClient::new(&env, &token);
        mint.mint(&trader, &(100 * TOKEN));
        mint.mint(&admin, &SEED);
        PropChallengeClient::new(&env, &program).fund_vault(&admin, &SEED);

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

    pub fn client(&self) -> PropChallengeClient<'_> {
        PropChallengeClient::new(&self.env, &self.program)
    }

    pub fn venue(&self) -> VenueTestClient<'_> {
        VenueTestClient::new(&self.env, &self.venue)
    }

    pub fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }

    pub fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    pub fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }

    /// A fast product: account 1000, fee 10, targets +1 % / +2 %,
    /// 80 % split, cap 10 %, buffer 1 %, no claim gap; it ends after 30 days
    /// without an order.
    pub fn demo_sprint(&self) -> Product {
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
                idle_secs: 30 * DAY,
            },
            rules: Rules {
                p1_bps: 100,
                p2_bps: 200,
                split_bps: 8_000,
                cap_bps: 1_000,
                buffer_bps: 100,
                claim_gap_secs: 0,
            },
            fee: 10 * TOKEN,
        }
    }

    pub fn open_btc(&self, account: u64, side: VenueSide) {
        self.venue().place(
            &self.trader,
            &account,
            &OrderReq::Open(OpenReq {
                market: 0,
                side,
                notional: 1_000 * TOKEN,
            }),
        );
    }

    /// From a tick boundary: open a 1000-token BTC long, hold it `hold`
    /// ticks and close it; stops at the tick where the close fills, so the
    /// account is flat as of now without an `advance`.
    pub fn round_trip(&self, account: u64, hold: u64) {
        let t = self.now();
        assert_eq!(t % RES, 0);
        self.open_btc(account, VenueSide::Long);
        self.at(t + hold * RES + 5);
        let v = self.venue();
        let pos = v.view(&account).state.positions.get(0).unwrap().id;
        v.place(&self.trader, &account, &OrderReq::Close(pos));
        self.at(t + (hold + 1) * RES);
    }

    /// Pass both phases (BTC must rise 1 % a tick); returns the funded account.
    pub fn fund(&self, challenge: u64) -> u64 {
        let c = self.client();
        self.round_trip(challenge, 2);
        assert_eq!(c.progress(&self.trader, &challenge), Stage::Phase2);
        self.round_trip(c.challenge(&challenge).account, 3);
        assert_eq!(c.progress(&self.trader, &challenge), Stage::Funded);
        c.challenge(&challenge).account
    }

    /// Whether `e` offers exactly these actions.
    fn actions_are(&self, e: &Evaluation, names: &[&str]) -> bool {
        let mut want = Vec::new(&self.env);
        for n in names {
            want.push_back(Symbol::new(&self.env, n));
        }
        e.actions == want
    }

    fn metric(&self, e: &Evaluation, label: &str) -> Metric {
        let label = Symbol::new(&self.env, label);
        e.metrics.iter().find(|m| m.label == label).unwrap()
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

    let bad: [fn(&mut Product); 14] = [
        |p| p.fee = 0,
        |p| p.limits.trail_bps = 10_000,
        |p| p.limits.start = ordeal_core::engine::MAX_START + 1,
        |p| p.finality_lag = 86_401,
        // Without an idle limit an abandoned challenge would hold its reserve.
        |p| p.limits.idle_secs = 0,
        |p| p.limits.idle_secs = MIN_IDLE_SECS - 1,
        |p| p.limits.idle_secs = MAX_IDLE_SECS + 1,
        |p| p.rules.p1_bps = 0,
        |p| p.rules.p1_bps = 10_001,
        |p| p.rules.p2_bps = 10_001,
        |p| p.rules.p2_bps = 0,
        |p| p.rules.split_bps = 0,
        |p| p.rules.cap_bps = 10_001,
        |p| p.rules.buffer_bps = 10_001,
    ];
    for f in bad {
        let mut p = s.demo_sprint();
        f(&mut p);
        assert_eq!(c.try_add_product(&p, &true), Err(Ok(Error::InvalidProduct)));
    }
    let mut p = s.demo_sprint();
    p.markets = Vec::new(&s.env);
    assert_eq!(c.try_add_product(&p, &true), Err(Ok(Error::InvalidProduct)));

    // A payout cap that rounds down to nothing could never be paid.
    let mut p = s.demo_sprint();
    p.limits.start = 5;
    (p.rules.cap_bps, p.rules.split_bps) = (1, 1);
    assert_eq!(c.try_add_product(&p, &true), Err(Ok(Error::InvalidProduct)));

    // Each phase has its own account, so neither target bounds the other.
    let mut p = s.demo_sprint();
    (p.rules.p1_bps, p.rules.p2_bps) = (800, 500);
    assert_eq!(c.add_product(&p, &true), 1);
}

#[test]
fn join_takes_the_fee_reserves_the_cap_and_opens_a_venue_account() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);

    let id = c.join(&s.trader, &0);
    // The trader authorised join, including the fee transfer under it.
    assert_eq!(s.env.auths()[0].0, s.trader);

    assert_eq!(s.balance(&s.trader), 90 * TOKEN);
    assert_eq!(s.balance(&s.program), SEED + 10 * TOKEN);
    assert_eq!(
        c.vault(),
        Vault {
            free: SEED + 10 * TOKEN - CAP,
            reserved: CAP,
            total_fees: 10 * TOKEN,
            total_paid: 0,
        }
    );
    assert_eq!(c.product(&0).sold, 1);
    let ch = c.challenge(&id);
    assert_eq!(
        (
            ch.trader,
            ch.product,
            ch.fee,
            ch.account,
            ch.stage,
            ch.reserved
        ),
        (s.trader.clone(), 0, 10 * TOKEN, id, Stage::Phase1, CAP)
    );

    // The venue account belongs to the trader and is managed by the program.
    let v = s.venue();
    let info = v.info(&id);
    assert_eq!(info.owner, s.trader);
    assert_eq!(info.manager, s.program);
    assert_eq!(info.oracle, s.oracle);
    assert_eq!(info.limits.start, 1_000 * TOKEN);
    assert_eq!(info.finality_lag, 0);
    assert_eq!(v.state(&id).status, VenueStatus::Active);

    // The program indexes challenges by trader.
    let second = c.join(&s.trader, &0);
    assert_eq!(c.challenges_of(&s.trader), vec![&s.env, id, second]);
    assert_eq!(c.challenges_of(&s.program).len(), 0);
}

#[test]
fn join_needs_room_for_the_cap_in_the_vault() {
    let s = Setup::new();
    let c = s.client();
    let mut big = s.demo_sprint();
    // Cap = 20000 * 10 % * 80 % = 1600 tokens, more than the vault has.
    big.limits.start = 20_000 * TOKEN;
    c.add_product(&big, &true);
    let before = c.vault();
    assert_eq!(
        c.try_join(&s.trader, &0),
        Err(Ok(Error::InsufficientLiquidity))
    );
    assert_eq!(c.vault(), before);
    assert_eq!(s.balance(&s.trader), 100 * TOKEN);
    // Funding the vault opens sales again.
    StellarAssetClient::new(&s.env, &s.token).mint(&s.admin, &(600 * TOKEN));
    c.fund_vault(&s.admin, &(600 * TOKEN));
    c.join(&s.trader, &0);
    assert_eq!(c.vault().free, 10 * TOKEN);
}

#[test]
fn the_trader_trades_on_the_venue_account() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let account = c.join(&s.trader, &0);

    let v = s.venue();
    let req = OrderReq::Open(OpenReq {
        market: 1,
        side: VenueSide::Short,
        notional: 500 * TOKEN,
    });
    v.place(&s.trader, &account, &req);
    s.at(START_TIME + RES);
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
fn join_without_funds_fails_and_changes_nothing() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let before = c.vault();
    let poor = Address::generate(&s.env);
    assert!(c.try_join(&poor, &0).is_err());
    assert_eq!(c.product(&0).sold, 0);
    assert_eq!(c.vault(), before);
}

#[test]
fn admin_withdraws_only_free_funds() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    c.join(&s.trader, &0);
    let to = Address::generate(&s.env);
    let free = SEED + 10 * TOKEN - CAP;
    assert_eq!(
        c.try_withdraw_free(&to, &(free + 1)),
        Err(Ok(Error::InsufficientFree))
    );
    assert_eq!(c.try_withdraw_free(&to, &0), Err(Ok(Error::InvalidAmount)));
    // To the vault itself it would be lost: no longer free, but still there.
    assert_eq!(
        c.try_withdraw_free(&s.program, &free),
        Err(Ok(Error::BadReceiver))
    );
    c.withdraw_free(&to, &free);
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.balance(&to), free);
    // The reserve stays in the contract.
    assert_eq!(s.balance(&s.program), CAP);
    assert_eq!(
        c.try_fund_vault(&s.admin, &0),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn join_passes_the_product_finality_lag_to_the_venue() {
    let s = Setup::new();
    let c = s.client();
    let mut lagged = s.demo_sprint();
    lagged.finality_lag = 40;
    c.add_product(&lagged, &true);
    let account = c.join(&s.trader, &0);
    assert_eq!(s.venue().info(&account).finality_lag, 40);
}

/// Phase 1 -> phase 2 -> funded -> payout, with BTC rising 1 % a tick.
#[test]
fn a_challenge_passes_both_phases_and_is_paid() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);

    let e = c.evaluate(&id);
    assert_eq!((e.stage, e.account), (Stage::Phase1, id));
    assert_eq!(s.metric(&e, "profit").goal, 10 * TOKEN);
    assert!(s.actions_are(&e, &[]));
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::BadStage)));

    // Phase 1: +2 % on 1000 minus two fees of about 0.45 clears +1 %.
    s.round_trip(id, 2);
    let e = c.evaluate(&id);
    assert!(s.metric(&e, "profit").value >= 10 * TOKEN);
    assert!(s.actions_are(&e, &["progress"]));
    // Only the trader may move on.
    let other = Address::generate(&s.env);
    assert_eq!(c.try_progress(&other, &id), Err(Ok(Error::NotTrader)));
    assert_eq!(c.progress(&s.trader, &id), Stage::Phase2);
    assert_eq!(s.env.auths()[0].0, s.trader);
    let v = s.venue();
    let phase1 = v.info(&id);
    // A fresh account at the start balance: the trader's, managed by the
    // program, with the same oracle, markets and limits as the last one.
    let fresh = |account: u64| {
        let info = v.info(&account);
        assert_eq!((&info.owner, &info.manager), (&s.trader, &s.program));
        assert_eq!(
            (&info.oracle, &info.markets, &info.limits),
            (&phase1.oracle, &phase1.markets, &phase1.limits)
        );
        assert_eq!(info.finality_lag, phase1.finality_lag);
        assert_eq!(info.opened_at, s.now());
        let sm = v.summary(&account);
        assert_eq!((sm.balance, sm.sod), (1_000 * TOKEN, 1_000 * TOKEN));
        assert_eq!(sm.floor, 980 * TOKEN);
    };
    let ch = c.challenge(&id);
    let phase2 = ch.account;
    assert_ne!(phase2, id);
    assert_eq!((ch.stage, ch.phase2), (Stage::Phase2, phase2));
    assert_eq!((ch.funded_at, ch.reserved), (0, CAP));
    fresh(phase2);

    // Phase 2 starts from nothing: the profit of phase 1 does not carry over.
    let e = c.evaluate(&id);
    assert_eq!((e.stage, e.account), (Stage::Phase2, phase2));
    let profit = s.metric(&e, "profit");
    assert_eq!((profit.value, profit.goal), (0, 20 * TOKEN));
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));
    s.round_trip(phase2, 1);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));
    s.round_trip(phase2, 2);
    assert_eq!(c.progress(&s.trader, &id), Stage::Funded);
    let ch = c.challenge(&id);
    let funded = ch.account;
    assert_eq!((ch.stage, ch.phase2), (Stage::Funded, phase2));
    assert!(funded != phase2 && funded != id);
    assert_eq!((ch.funded_at, ch.reserved), (s.now(), CAP));
    fresh(funded);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::BadStage)));

    // Funded: below the trailing lock (start + 2 %) payouts wait.
    s.round_trip(funded, 1);
    let sm = v.summary(&funded);
    assert!(sm.balance > 1_000 * TOKEN && sm.floor < 1_000 * TOKEN);
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::FloorNotLocked)));
    assert!(s.actions_are(&c.evaluate(&id), &[]));

    s.round_trip(funded, 3);
    let sm = v.summary(&funded);
    assert_eq!(sm.floor, 1_000 * TOKEN);
    let expected = (sm.balance - 1_010 * TOKEN) * 8_000 / 10_000;
    assert!(expected > 0 && expected < CAP);
    let e = c.evaluate(&id);
    assert_eq!(s.metric(&e, "claimable").value, expected);
    assert!(s.actions_are(&e, &["claim"]));

    let before = s.balance(&s.trader);
    assert_eq!(c.claim(&s.trader, &id), expected);
    assert_eq!(s.balance(&s.trader), before + expected);
    let ch = c.challenge(&id);
    assert_eq!(ch.paid, expected);
    // The payout comes out of the reserve, which is never topped up.
    assert_eq!(ch.reserved, CAP - expected);
    let vault = c.vault();
    assert_eq!(vault.total_paid, expected);
    assert_eq!(vault.reserved, CAP - expected);
    assert_eq!(vault.free, SEED + 10 * TOKEN - CAP);
    assert_eq!(s.balance(&s.program), vault.free + vault.reserved);

    // The same profit is never paid twice.
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::NothingToClaim)));
    assert_eq!(s.metric(&c.evaluate(&id), "claimable").value, 0);
}

#[test]
fn payouts_stop_at_the_lifetime_cap_and_wait_for_the_gap() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    let mut p = s.demo_sprint();
    // Cap = 1000 * 1 % * 80 % = 8 tokens; one day between payouts.
    p.rules.cap_bps = 100;
    p.rules.claim_gap_secs = 86_400;
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    s.round_trip(funded, 4);

    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::ClaimTooEarly)));
    let funded_at = c.challenge(&id).funded_at;
    // The account is flat, so moving time on changes nothing on it.
    s.at(funded_at + 86_400);
    assert_eq!(c.claim(&s.trader, &id), 8 * TOKEN);
    let ch = c.challenge(&id);
    // 8 tokens at an 80 % split use up 10 tokens of profit, and the whole
    // lifetime cap.
    assert_eq!(
        (ch.paid, ch.claimed, ch.reserved),
        (8 * TOKEN, 10 * TOKEN, 0)
    );
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::ClaimTooEarly)));
    s.at(funded_at + 2 * 86_400);
    // More profit is left, but the challenge has been paid its cap.
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::NothingToClaim)));
    let vault = c.vault();
    assert_eq!((vault.reserved, vault.total_paid), (0, 8 * TOKEN));
    assert_eq!(vault.free, SEED + 10 * TOKEN - 8 * TOKEN);
}

/// A trader who knows every future price (the demo oracle's series is
/// public) can take at most the lifetime cap from one challenge; the vault's
/// free funds are untouched and others can still join.
#[test]
fn a_known_series_cannot_take_more_than_the_cap() {
    // BTC rises 1 % per tick (known in advance).
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    let free = c.vault().free;
    for _ in 0..15 {
        // A 4,000-token long (4x the start) for 2 ticks, then claim.
        let t = s.now();
        s.venue().place(
            &s.trader,
            &funded,
            &OrderReq::Open(OpenReq {
                market: 0,
                side: VenueSide::Long,
                notional: 4_000 * TOKEN,
            }),
        );
        s.at(t + 2 * RES + 5);
        let pos = s.venue().view(&funded).state.positions.get(0).unwrap().id;
        s.venue().place(&s.trader, &funded, &OrderReq::Close(pos));
        s.at(t + 3 * RES);
        let _ = c.try_claim(&s.trader, &id);
    }
    let ch = c.challenge(&id);
    assert_eq!((ch.paid, ch.reserved), (CAP, 0));
    let vault = c.vault();
    assert_eq!(
        (vault.free, vault.reserved, vault.total_paid),
        (free, 0, CAP)
    );
    let other = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.token).mint(&other, &(100 * TOKEN));
    assert!(c.try_join(&other, &0).is_ok());
}

#[test]
fn stage_changes_need_a_flat_account() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    // A new order, not yet filled, blocks the stage change.
    s.open_btc(id, VenueSide::Long);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::NotFlat)));
    assert!(s.actions_are(&c.evaluate(&id), &[]));
}

/// BTC falls 1 % a tick: a 1000-token long breaks the 2 % trailing floor.
fn halted() -> (Setup, u64) {
    let s = Setup::with_btc(&path(-100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.open_btc(id, VenueSide::Long);
    s.at(START_TIME + 5 * RES);
    assert_eq!(s.venue().summary(&id).status, VenueStatus::Halted);
    (s, id)
}

#[test]
fn a_halt_fails_the_challenge_and_releases_the_reserve() {
    let (s, id) = halted();
    let c = s.client();
    let e = c.evaluate(&id);
    assert_eq!(e.stage, Stage::Failed);
    assert!(s.actions_are(&e, &["release"]));
    // The stored stage is unchanged until someone records the halt.
    assert_eq!(c.challenge(&id).stage, Stage::Phase1);

    // Anyone may record it; it needs no authorisation.
    assert_eq!(c.release(&id), Stage::Failed);
    assert!(s.env.auths().is_empty());
    let ch = c.challenge(&id);
    assert_eq!((ch.stage, ch.reserved), (Stage::Failed, 0));
    let vault = c.vault();
    assert_eq!((vault.free, vault.reserved), (SEED + 10 * TOKEN, 0));
    // Recording it again changes nothing; trader calls see the failure.
    assert_eq!(c.release(&id), Stage::Failed);
    assert_eq!(c.vault(), vault);
    assert_eq!(c.progress(&s.trader, &id), Stage::Failed);
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::BadStage)));
    assert!(s.actions_are(&c.evaluate(&id), &[]));
}

#[test]
fn a_trader_call_records_a_halt_itself() {
    let (s, id) = halted();
    let c = s.client();
    // progress succeeds so the failure is stored, rather than reverting.
    assert_eq!(c.progress(&s.trader, &id), Stage::Failed);
    assert_eq!(c.challenge(&id).stage, Stage::Failed);
    assert_eq!(c.vault().reserved, 0);
}

/// The trader keeps a passed account on the venue, but the challenge has left
/// it: neither a loss nor a profit made there counts.
#[test]
fn a_passed_account_no_longer_counts() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    c.progress(&s.trader, &id);
    let phase2 = c.challenge(&id).account;

    // More than the phase 2 target, made on the phase 1 account.
    s.round_trip(id, 4);
    assert!(s.venue().summary(&id).balance > 1_040 * TOKEN);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));

    // Then a loss that halts it.
    s.open_btc(id, VenueSide::Short);
    s.at(s.now() + 12 * RES);
    assert_eq!(s.venue().summary(&id).status, VenueStatus::Halted);
    assert_eq!(c.release(&id), Stage::Phase2);
    assert_eq!(c.evaluate(&id).stage, Stage::Phase2);
    assert_eq!(c.vault().reserved, CAP);

    // Phase 2 is decided by its own account, and so is the funded stage.
    s.round_trip(phase2, 3);
    assert_eq!(c.progress(&s.trader, &id), Stage::Funded);
    let funded = c.challenge(&id).account;
    s.round_trip(phase2, 5);
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::FloorNotLocked)));
    s.open_btc(phase2, VenueSide::Short);
    s.at(s.now() + 12 * RES);
    assert_eq!(s.venue().summary(&phase2).status, VenueStatus::Halted);
    assert_eq!(c.release(&id), Stage::Funded);
    s.round_trip(funded, 4);
    assert!(c.claim(&s.trader, &id) > 0);
}

#[test]
fn a_halt_in_phase_2_fails_the_challenge() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    c.progress(&s.trader, &id);
    let phase2 = c.challenge(&id).account;
    s.open_btc(phase2, VenueSide::Short);
    s.at(s.now() + 5 * RES);
    assert_eq!(s.venue().summary(&phase2).status, VenueStatus::Halted);

    // The passed phase 1 account cannot rescue it.
    assert_eq!(c.progress(&s.trader, &id), Stage::Failed);
    let ch = c.challenge(&id);
    assert_eq!(
        (ch.stage, ch.account, ch.reserved),
        (Stage::Failed, phase2, 0)
    );
    let vault = c.vault();
    assert_eq!((vault.free, vault.reserved), (SEED + 10 * TOKEN, 0));
    assert_eq!(c.progress(&s.trader, &id), Stage::Failed);
    assert_eq!(c.challenge(&id).account, phase2);
}

/// A delegate's key is tied to one account: it does not follow the trader to
/// the next phase.
#[test]
fn a_delegate_does_not_carry_over_to_the_next_account() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let agent = Address::generate(&s.env);
    v.set_delegate(&s.trader, &id, &agent, &1_000);
    s.round_trip(id, 2);
    // The delegate cannot move the challenge on either.
    assert_eq!(c.try_progress(&agent, &id), Err(Ok(Error::NotTrader)));
    c.progress(&s.trader, &id);
    let phase2 = c.challenge(&id).account;
    assert_eq!(v.delegate(&phase2), None);
    let order = OrderReq::Open(OpenReq {
        market: 0,
        side: VenueSide::Long,
        notional: TOKEN,
    });
    assert!(v.try_place(&agent, &id, &order).is_ok());
    assert!(v.try_place(&agent, &phase2, &order).is_err());
}

/// One pass opens one account: a second call in the same ledger finds the new
/// account at its start balance, below even the smallest target.
#[test]
fn a_pass_counts_once() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    let mut p = s.demo_sprint();
    (p.rules.p1_bps, p.rules.p2_bps) = (1, 1);
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    assert_eq!(c.progress(&s.trader, &id), Stage::Phase2);
    let ch = c.challenge(&id);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));
    assert_eq!(c.challenge(&id), ch);
}

#[test]
fn moving_on_and_claiming_need_the_traders_signature() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    let before = c.challenge(&id);
    s.env.set_auths(&[]);
    assert!(c.try_progress(&s.trader, &id).is_err());
    assert_eq!(c.challenge(&id), before);

    s.env.mock_all_auths();
    c.progress(&s.trader, &id);
    s.round_trip(c.challenge(&id).account, 3);
    c.progress(&s.trader, &id);
    s.round_trip(c.challenge(&id).account, 4);
    let (before, vault) = (c.challenge(&id), c.vault());
    s.env.set_auths(&[]);
    assert!(c.try_claim(&s.trader, &id).is_err());
    assert_eq!((c.challenge(&id), c.vault()), (before, vault));
    s.env.mock_all_auths();
    assert!(c.claim(&s.trader, &id) > 0);
}

/// A funded account that halts after a first payout returns only what is left
/// of its reserve, once.
#[test]
fn a_halt_after_a_payout_releases_the_rest_of_the_reserve() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    s.round_trip(funded, 4);
    let paid = c.claim(&s.trader, &id);
    assert!(paid > 0 && paid < CAP);

    s.open_btc(funded, VenueSide::Short);
    s.at(s.now() + 12 * RES);
    assert_eq!(s.venue().summary(&funded).status, VenueStatus::Halted);
    // A claim records the failure and pays nothing.
    assert_eq!(c.claim(&s.trader, &id), 0);
    let ch = c.challenge(&id);
    assert_eq!((ch.stage, ch.reserved, ch.paid), (Stage::Failed, 0, paid));
    let vault = c.vault();
    assert_eq!((vault.reserved, vault.total_paid), (0, paid));
    assert_eq!(vault.free, SEED + 10 * TOKEN - paid);
    assert_eq!(s.balance(&s.program), vault.free);
    assert_eq!(c.release(&id), Stage::Failed);
    assert_eq!(c.vault(), vault);
}

/// With prices that are final only later, a result counts once it is final.
#[test]
fn a_target_counts_once_its_prices_are_final() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    let mut p = s.demo_sprint();
    p.finality_lag = 40;
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    let t = s.now();
    s.open_btc(id, VenueSide::Long);
    s.at(t + 3 * RES + 45);
    let pos = v.view(&id).state.positions.get(0).unwrap().id;
    v.place(&s.trader, &id, &OrderReq::Close(pos));
    // The close fills at the next tick, which is final 40 s after it.
    s.at(t + 8 * RES + 39);
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::NotFlat)));
    s.at(t + 8 * RES + 40);
    assert_eq!(c.progress(&s.trader, &id), Stage::Phase2);
    assert_eq!(v.info(&c.challenge(&id).account).finality_lag, 40);
}

/// Anyone can open venue accounts, in any owner's name. The program uses
/// only those it opened itself.
#[test]
fn accounts_opened_by_others_never_count() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let info = v.info(&id);
    let own = v.open_account(
        &s.trader,
        &s.trader,
        &info.oracle,
        &info.markets,
        &info.limits,
        &0,
    );
    s.round_trip(own, 2);
    assert!(v.summary(&own).balance > 1_010 * TOKEN);
    assert_eq!(
        c.try_progress(&s.trader, &own),
        Err(Ok(Error::ChallengeNotFound))
    );
    assert_eq!(c.try_progress(&s.trader, &id), Err(Ok(Error::TargetNotMet)));
    assert_eq!(c.challenges_of(&s.trader), vec![&s.env, id]);

    // A challenge is known by its first account only, so a later account's
    // number never names one.
    s.round_trip(id, 2);
    c.progress(&s.trader, &id);
    let phase2 = c.challenge(&id).account;
    // Accounts opened by others do not even move the number on.
    assert_eq!((phase2, own > venue::IDS_PER_MANAGER), (id + 1, true));
    assert_eq!(v.info(&phase2).manager, s.program);
    assert_eq!(
        c.try_progress(&s.trader, &phase2),
        Err(Ok(Error::ChallengeNotFound))
    );
}

#[test]
fn release_does_nothing_while_the_account_is_active() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    assert_eq!(c.release(&id), Stage::Phase1);
    assert_eq!(c.vault().reserved, CAP);
    assert_eq!(c.try_release(&99), Err(Ok(Error::ChallengeNotFound)));
}

/// A challenge nobody uses ends, and the vault gets its reserve back. Anyone
/// may record it.
#[test]
fn an_abandoned_challenge_gives_its_reserve_back() {
    let s = Setup::new();
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let expires_in = |e: &Evaluation| s.metric(e, "expires_in");
    let e = c.evaluate(&id);
    assert_eq!(expires_in(&e).value, i128::from(30 * DAY));
    assert_eq!(expires_in(&e).unit, Unit::Seconds);
    // An order two days later starts the count again.
    s.at(START_TIME + 2 * DAY);
    let order = OrderReq::Limit(venue::PricedReq {
        market: 0,
        side: VenueSide::Long,
        notional: TOKEN,
        price: P,
    });
    let placed = s.venue().place(&s.trader, &id, &order);
    s.venue().cancel(&s.trader, &id, &placed.order);
    s.at(START_TIME + 32 * DAY - 1);
    assert_eq!(expires_in(&c.evaluate(&id)).value, 1);
    assert_eq!(c.release(&id), Stage::Phase1);
    assert_eq!(c.vault().reserved, CAP);

    s.at(START_TIME + 32 * DAY);
    let e = c.evaluate(&id);
    assert_eq!(e.stage, Stage::Expired);
    assert!(s.actions_are(&e, &["release"]));
    assert_eq!(c.challenge(&id).stage, Stage::Phase1);
    assert_eq!(c.release(&id), Stage::Expired);
    assert!(s.env.auths().is_empty(), "anyone may record it");
    let ch = c.challenge(&id);
    assert_eq!((ch.stage, ch.reserved), (Stage::Expired, 0));
    let vault = c.vault();
    assert_eq!((vault.free, vault.reserved), (SEED + 10 * TOKEN, 0));
    // It stays over, and recording it again changes nothing.
    assert_eq!(c.release(&id), Stage::Expired);
    assert_eq!(c.progress(&s.trader, &id), Stage::Expired);
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::BadStage)));
    assert!(s.actions_are(&c.evaluate(&id), &[]));
    assert_eq!((c.challenge(&id), c.vault()), (ch, vault));
}

/// The target alone is not enough: a trader who reached it and never moved on
/// has abandoned the challenge too.
#[test]
fn a_passed_phase_nobody_moves_on_from_expires() {
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(id, 2);
    let due = s.venue().summary(&id).expires_at;
    s.at(due - 1);
    assert!(s.actions_are(&c.evaluate(&id), &["progress"]));
    // The account ends at the next tick, but the time to move on is over
    // already: otherwise it would last as long as nobody processes that tick.
    s.at(due);
    assert!(!due.is_multiple_of(RES));
    assert_eq!(s.venue().summary(&id).status, VenueStatus::Active);
    assert!(s.actions_are(&c.evaluate(&id), &[]));
    assert_eq!(
        c.try_progress(&s.trader, &id),
        Err(Ok(Error::AccountBehind))
    );
    s.at(due + RES);
    assert_eq!(c.progress(&s.trader, &id), Stage::Expired);
    assert_eq!(c.vault().reserved, 0);
}

/// What a funded trader has earned is theirs, also after the account expired:
/// only the rest of the reserve goes back.
#[test]
fn a_payout_that_is_due_outlives_the_account() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    let mut p = s.demo_sprint();
    p.limits.idle_secs = DAY;
    p.rules.claim_gap_secs = 3 * DAY;
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    let funded_at = c.challenge(&id).funded_at;
    s.round_trip(funded, 4);
    let owed = s.metric(&c.evaluate(&id), "claimable").value;
    assert!(owed > 0 && owed < CAP);

    // The account expires before the first payout may be taken.
    s.at(s.now() + DAY);
    assert_eq!(v.summary(&funded).status, VenueStatus::Expired);
    let e = c.evaluate(&id);
    assert_eq!(e.stage, Stage::Funded);
    assert_eq!(s.metric(&e, "claimable").value, owed);
    assert!(s.actions_are(&e, &["release"]));
    assert_eq!(c.release(&id), Stage::Funded);
    assert_eq!(c.challenge(&id).reserved, owed);
    let vault = c.vault();
    assert_eq!(vault.reserved, owed);
    assert_eq!(vault.free, SEED + 10 * TOKEN - owed);
    // A second call finds nothing more to do.
    assert_eq!(c.release(&id), Stage::Funded);
    assert_eq!(c.vault(), vault);
    assert!(s.actions_are(&c.evaluate(&id), &[]));
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::ClaimTooEarly)));

    // Much later it is still there, to the last token.
    s.at(funded_at + 300 * DAY);
    assert!(s.actions_are(&c.evaluate(&id), &["claim"]));
    let before = s.balance(&s.trader);
    assert_eq!(c.claim(&s.trader, &id), owed);
    assert_eq!(s.balance(&s.trader), before + owed);
    let ch = c.challenge(&id);
    assert_eq!((ch.stage, ch.reserved, ch.paid), (Stage::Expired, 0, owed));
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::BadStage)));
    assert_eq!(s.balance(&s.program), c.vault().free);
}

/// Profit is owed only once payouts are open. An account that expires before
/// that owes nothing, however much it made, so its whole reserve goes back.
#[test]
fn an_account_that_expires_before_payouts_open_owes_nothing() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    let mut p = s.demo_sprint();
    p.limits.idle_secs = DAY;
    p.limits.trail_bps = 1_000; // payouts open at +10 %
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    s.round_trip(funded, 4);
    let sm = v.summary(&funded);
    assert!(sm.balance > 1_030 * TOKEN && sm.floor < 1_000 * TOKEN);

    s.at(s.now() + DAY);
    let e = c.evaluate(&id);
    assert_eq!(e.stage, Stage::Expired);
    assert!(s.actions_are(&e, &["release"]));
    assert_eq!(c.release(&id), Stage::Expired);
    let (ch, vault) = (c.challenge(&id), c.vault());
    assert_eq!((ch.stage, ch.reserved, ch.paid), (Stage::Expired, 0, 0));
    assert_eq!((vault.free, vault.reserved), (SEED + 10 * TOKEN, 0));
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::BadStage)));
}

/// A day's loss can halt a funded account that is still well above its start.
/// What it had earned and not claimed is lost with it.
#[test]
fn a_halt_takes_what_was_not_claimed() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    s.round_trip(funded, 10);
    assert!(s.metric(&c.evaluate(&id), "claimable").value > 40 * TOKEN);

    // The next day starts from that profit and loses more than 3 % of it: the
    // replay runs back and forth, and rises again by then.
    s.at(s.now() + DAY + 110 * RES);
    s.open_btc(funded, VenueSide::Short);
    s.at(s.now() + 12 * RES);
    let sm = v.summary(&funded);
    assert_eq!(sm.status, VenueStatus::Halted);
    assert!(sm.balance > 1_030 * TOKEN && sm.floor == 1_000 * TOKEN);
    let e = c.evaluate(&id);
    assert_eq!(e.stage, Stage::Failed);
    assert!(s.actions_are(&e, &["release"]));
    assert_eq!(c.claim(&s.trader, &id), 0);
    let (ch, vault) = (c.challenge(&id), c.vault());
    assert_eq!((ch.stage, ch.reserved, ch.paid), (Stage::Failed, 0, 0));
    assert_eq!((vault.free, vault.reserved), (SEED + 10 * TOKEN, 0));
}

/// A claim nobody prepared with `release` does both: it frees the rest of the
/// reserve and pays. Open positions count at the price they closed at.
#[test]
fn a_claim_after_the_account_expired_pays_what_its_positions_closed_at() {
    let s = Setup::with_btc(&path(100, 200));
    let (c, v) = (s.client(), s.venue());
    let mut p = s.demo_sprint();
    p.limits.idle_secs = DAY;
    c.add_product(&p, &true);
    let id = c.join(&s.trader, &0);
    let funded = s.fund(id);
    s.round_trip(funded, 4);
    let flat = v.summary(&funded).balance;
    s.venue().place(
        &s.trader,
        &funded,
        &OrderReq::Open(OpenReq {
            market: 1,
            side: VenueSide::Long,
            notional: 100 * TOKEN,
        }),
    );
    s.at(s.now() + DAY);
    // Far behind: neither call may decide anything yet.
    assert_eq!(c.try_claim(&s.trader, &id), Err(Ok(Error::AccountBehind)));
    assert_eq!(c.release(&id), Stage::Funded);
    assert!(s.actions_are(&c.evaluate(&id), &["advance"]));
    while v.advance(&funded, &u64::MAX).more {}
    let sm = v.summary(&funded);
    assert_eq!((sm.status, sm.positions), (VenueStatus::Expired, 0));
    assert_eq!(sm.balance, flat - 2 * 450_000, "ETH is flat: two fees");
    let owed = (sm.balance - 1_010 * TOKEN) * 8_000 / 10_000;
    assert!(s.actions_are(&c.evaluate(&id), &["release", "claim"]));
    assert_eq!(c.claim(&s.trader, &id), owed);
    let ch = c.challenge(&id);
    assert_eq!((ch.stage, ch.reserved), (Stage::Expired, 0));
    let vault = c.vault();
    assert_eq!((vault.reserved, vault.total_paid), (0, owed));
    assert_eq!(s.balance(&s.program), vault.free);
}

/// A program that sells nothing new, like one that was replaced, still runs
/// the challenges it sold: they keep it live.
#[test]
fn a_program_that_sells_nothing_new_stays_live_while_its_challenges_run() {
    use soroban_sdk::testutils::storage::Instance as _;
    let s = Setup::with_btc(&path(100, 200));
    let c = s.client();
    // Entries live 60 days at most.
    s.env.ledger().set_max_entry_ttl(60 * DAY_LEDGERS);
    c.add_product(&s.demo_sprint(), &true);
    let id = c.join(&s.trader, &0);
    s.round_trip(c.challenge(&id).account, 2);
    // 40 days of ledgers on (the clock of these tests runs on its own), the
    // trader moves on; nobody bought anything in between.
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + 40 * DAY_LEDGERS);
    assert_eq!(c.progress(&s.trader, &id), Stage::Phase2);
    let ttl = s
        .env
        .as_contract(&s.program, || s.env.storage().instance().get_ttl());
    assert!(ttl >= BUMP_THRESHOLD, "{ttl}");
}
