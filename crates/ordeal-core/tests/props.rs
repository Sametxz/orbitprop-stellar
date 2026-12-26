//! Property tests for ordeal-core math.

use ordeal_core::fixed::{div_ceil, div_floor, mul_div_ceil, mul_div_floor, rescale, Rounding};
use ordeal_core::margin::{required_margin, total_margin};
use ordeal_core::pnl::{equity, fill_fee, pnl, Marked, Side};
use ordeal_core::risk::{self, daily_floor, day_roll, trailing_lock, RiskParams};
use proptest::prelude::*;

// Realistic ranges: amounts up to 10^9 tokens at 7 decimals, prices from
// 10^-6 to 10^7 at 14 decimals. Products stay far below i128::MAX.
fn amount() -> impl Strategy<Value = i128> {
    0i128..=1_000_000_000 * 10_000_000
}
fn price() -> impl Strategy<Value = i128> {
    100_000_000i128..=10_000_000 * 100_000_000_000_000
}
fn side() -> impl Strategy<Value = Side> {
    prop_oneof![Just(Side::Long), Just(Side::Short)]
}
fn marked() -> impl Strategy<Value = Marked> {
    (side(), amount(), price(), price()).prop_map(|(side, notional, entry, mark)| Marked {
        side,
        notional,
        entry,
        mark,
    })
}
fn params() -> impl Strategy<Value = RiskParams> {
    (1i128..=1_000_000 * 10_000_000, 1u32..=10_000, 1u32..10_000).prop_map(
        |(start, daily_bps, trail_bps)| RiskParams {
            start,
            daily_bps,
            trail_bps,
        },
    )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2_000))]

    // ---- fixed ----

    #[test]
    fn floor_and_ceil_bracket_the_exact_quotient(a in any::<i64>(), d in any::<i64>()) {
        prop_assume!(d != 0);
        let (a, d) = (i128::from(a), i128::from(d));
        let f = div_floor(a, d).unwrap();
        let c = div_ceil(a, d).unwrap();
        // f <= a/d <= c, and they differ by at most one.
        if d > 0 {
            prop_assert!(f * d <= a && a < (f + 1) * d);
            prop_assert!(c * d >= a && a > (c - 1) * d);
        } else {
            prop_assert!(f * d >= a && a > (f + 1) * d);
            prop_assert!(c * d <= a && a < (c - 1) * d);
        }
        prop_assert!(c - f == 0 || c - f == 1);
        prop_assert_eq!(c == f, a % d == 0);
    }

    #[test]
    fn mul_div_matches_div(a in any::<i64>(), b in any::<i64>(), d in any::<i64>()) {
        prop_assume!(d != 0);
        let (a, b, d) = (i128::from(a), i128::from(b), i128::from(d));
        prop_assert_eq!(mul_div_floor(a, b, d), div_floor(a * b, d));
        prop_assert_eq!(mul_div_ceil(a, b, d), div_ceil(a * b, d));
    }

    #[test]
    fn rescale_round_trip(v in any::<i64>(), from in 0u32..=14, up in 0u32..=14) {
        let v = i128::from(v);
        let to = from + up;
        let scaled = rescale(v, from, to, Rounding::Floor).unwrap();
        prop_assert_eq!(rescale(scaled, to, from, Rounding::Floor), Ok(v));
        prop_assert_eq!(rescale(scaled, to, from, Rounding::Ceil), Ok(v));
    }

    #[test]
    fn rescale_down_brackets(v in any::<i64>(), to in 0u32..=7, down in 1u32..=7) {
        let v = i128::from(v);
        let from = to + down;
        let f = rescale(v, from, to, Rounding::Floor).unwrap();
        let c = rescale(v, from, to, Rounding::Ceil).unwrap();
        let k = 10i128.pow(down);
        prop_assert!(f * k <= v && v <= c * k);
        prop_assert!(c - f <= 1);
    }

    // ---- pnl ----

    /// Long and short PnL on the same inputs cancel, except that floor
    /// rounding can take one more unit from the pair (never give one).
    #[test]
    fn pnl_antisymmetry(n in amount(), entry in price(), mark in price()) {
        let long = pnl(Side::Long, n, entry, mark).unwrap();
        let short = pnl(Side::Short, n, entry, mark).unwrap();
        let sum = long + short;
        prop_assert!(sum == 0 || sum == -1, "long {long} short {short}");
        let exact = (n * (mark - entry)) % entry == 0;
        prop_assert_eq!(sum == 0, exact);
    }

    /// The trader never gets more than the exact rational PnL, and loses less
    /// than one unit to rounding.
    #[test]
    fn pnl_rounding_never_favours_trader(s in side(), n in amount(), entry in price(), mark in price()) {
        let got = pnl(s, n, entry, mark).unwrap();
        let exact_num = s.sign() * n * (mark - entry); // exact pnl = exact_num / entry
        prop_assert!(got * entry <= exact_num);
        prop_assert!(exact_num < (got + 1) * entry);
    }

    #[test]
    fn pnl_zero_at_entry(s in side(), n in amount(), entry in price()) {
        prop_assert_eq!(pnl(s, n, entry, entry), Ok(0));
    }

    #[test]
    fn pnl_monotone_in_mark(n in amount(), entry in price(), a in price(), b in price()) {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        prop_assert!(pnl(Side::Long, n, entry, lo).unwrap() <= pnl(Side::Long, n, entry, hi).unwrap());
        prop_assert!(pnl(Side::Short, n, entry, lo).unwrap() >= pnl(Side::Short, n, entry, hi).unwrap());
    }

    #[test]
    fn equity_is_balance_plus_sum_of_pnl(balance in amount(), ps in prop::collection::vec(marked(), 0..6)) {
        let expected = ps.iter().fold(balance, |acc, p| acc + pnl(p.side, p.notional, p.entry, p.mark).unwrap());
        prop_assert_eq!(equity(balance, &ps), Ok(expected));
        // Order of positions does not matter.
        let rev: Vec<Marked> = ps.iter().rev().copied().collect();
        prop_assert_eq!(equity(balance, &rev), Ok(expected));
    }

    #[test]
    fn fee_never_favours_trader(n in amount(), ppm in 0u32..1_000_000) {
        let fee = fill_fee(n, ppm).unwrap();
        let exact_num = n * i128::from(ppm); // exact fee = exact_num / 10^6
        prop_assert!(fee * 1_000_000 >= exact_num);
        prop_assert!((fee - 1) * 1_000_000 < exact_num);
    }

    // ---- margin ----

    #[test]
    fn margin_never_favours_trader(n in amount(), lev in 1u32..=100) {
        let m = required_margin(n, lev).unwrap();
        prop_assert!(m * i128::from(lev) >= n);
        prop_assert!((m - 1) * i128::from(lev) < n);
    }

    #[test]
    fn margin_monotone_in_notional(a in amount(), b in amount(), lev in 1u32..=100) {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        prop_assert!(required_margin(lo, lev).unwrap() <= required_margin(hi, lev).unwrap());
    }

    #[test]
    fn margin_antitone_in_leverage(n in amount(), a in 1u32..=100, b in 1u32..=100) {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        prop_assert!(required_margin(n, lo).unwrap() >= required_margin(n, hi).unwrap());
    }

    #[test]
    fn adding_a_position_never_lowers_total_margin(
        ps in prop::collection::vec((amount(), 1u32..=100), 0..6),
        extra in (amount(), 1u32..=100),
    ) {
        let before = total_margin(ps.iter().copied()).unwrap();
        let after = total_margin(ps.iter().copied().chain([extra])).unwrap();
        prop_assert!(after >= before);
        prop_assert_eq!(after - before, required_margin(extra.0, extra.1).unwrap());
    }

    // ---- risk ----

    #[test]
    fn floor_never_decreases_and_never_exceeds_start(
        p in params(),
        balances in prop::collection::vec(0i128..=3_000_000 * 10_000_000, 1..20),
    ) {
        let mut s = risk::initial(&p, 0).unwrap();
        prop_assert!(s.floor <= p.start);
        for b in balances {
            let next = trailing_lock(&s, &p, b).unwrap();
            prop_assert!(next.floor >= s.floor);
            prop_assert!(next.floor <= p.start);
            prop_assert!(next.hwm >= s.hwm && next.hwm >= b);
            s = next;
        }
    }

    #[test]
    fn day_roll_is_idempotent_and_forward_only(
        p in params(), t0 in 0u64..1_000_000_000, dt in 0u64..10_000_000, b in amount(),
    ) {
        let s = risk::initial(&p, t0).unwrap();
        let r = day_roll(&s, t0 + dt, b);
        prop_assert!(r.day_index >= s.day_index);
        prop_assert_eq!(day_roll(&r, t0 + dt, b), r);
        // A timestamp from an earlier day never rolls back.
        prop_assert_eq!(day_roll(&r, t0, b), r);
    }

    #[test]
    fn daily_floor_never_favours_trader(sod in amount(), bps in 1u32..=10_000) {
        let f = daily_floor(sod, bps).unwrap();
        // Exact floor is sod * (1 - bps/10^4); ours is at or above it.
        prop_assert!(f * 10_000 >= sod * (10_000 - i128::from(bps)));
        prop_assert!(f <= sod);
    }

    /// Lower equity never turns a breach into a pass.
    #[test]
    fn breach_is_monotone_in_equity(
        p in params(), e1 in amount(), e2 in amount(), bal in amount(), ts in 0u64..1_000_000,
    ) {
        let s = risk::initial(&p, 0).unwrap();
        let (lo, hi) = if e1 <= e2 { (e1, e2) } else { (e2, e1) };
        if risk::test(&s, &p, hi, bal, ts).unwrap().is_some() {
            prop_assert!(risk::test(&s, &p, lo, bal, ts).unwrap().is_some());
        }
    }
}
