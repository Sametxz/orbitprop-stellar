//! Risk floor: trailing lock, daily roll and the breach test.
//!
//! Limits are data given to an account (`RiskParams`); the core does not know
//! which program set them. All deductions round down, so every floor rounds
//! up, which is stricter for the trader.

use crate::fixed::mul_div_floor;
use crate::MathError;

/// Basis points per whole (100 %).
pub const BPS: i128 = 10_000;
/// Length of a risk day in seconds. Days start at multiples of this (UTC).
pub const DAY_SECS: u64 = 86_400;

/// Risk limits of one account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RiskParams {
    /// Starting balance.
    pub start: i128,
    /// Largest loss within one day, relative to the start-of-day balance. `1..=10_000`.
    pub daily_bps: u32,
    /// Trailing drawdown, relative to `start`. `1..10_000`.
    pub trail_bps: u32,
}

impl RiskParams {
    pub fn validate(&self) -> Result<(), MathError> {
        let ok = self.start > 0
            && (1..=10_000).contains(&self.daily_bps)
            && (1..10_000).contains(&self.trail_bps);
        if ok {
            Ok(())
        } else {
            Err(MathError::InvalidInput)
        }
    }

    /// `floor(start * trail_bps / 10^4)`: the trailing distance.
    pub fn trail_amount(&self) -> Result<i128, MathError> {
        mul_div_floor(self.start, i128::from(self.trail_bps), BPS)
    }
}

/// Risk state carried by an account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RiskState {
    /// Highest realised balance so far.
    pub hwm: i128,
    /// Trailing floor. Never decreases; locks at `start`.
    pub floor: i128,
    /// `t / DAY_SECS` of the current risk day.
    pub day_index: u64,
    /// Balance at the start of the current risk day.
    pub sod: i128,
}

/// Which limit an equity value breaks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Breach {
    /// Equity fell below the trailing floor.
    Trailing,
    /// Equity fell below the daily floor.
    Daily,
}

/// Day index of a timestamp in seconds.
pub const fn day_of(t: u64) -> u64 {
    t / DAY_SECS
}

/// Fresh state for an account that starts at `now`.
pub fn initial(params: &RiskParams, now: u64) -> Result<RiskState, MathError> {
    params.validate()?;
    let floor = params
        .start
        .checked_sub(params.trail_amount()?)
        .ok_or(MathError::Overflow)?;
    Ok(RiskState {
        hwm: params.start,
        floor,
        day_index: day_of(now),
        sod: params.start,
    })
}

/// Update the high-water mark and trailing floor after a realised balance change:
/// `hwm = max(hwm, balance)`, `floor = max(floor, min(start, hwm - trail))`.
pub fn trailing_lock(
    state: &RiskState,
    params: &RiskParams,
    balance: i128,
) -> Result<RiskState, MathError> {
    let hwm = state.hwm.max(balance);
    let trailed = hwm
        .checked_sub(params.trail_amount()?)
        .ok_or(MathError::Overflow)?;
    Ok(RiskState {
        hwm,
        floor: state.floor.max(trailed.min(params.start)),
        ..*state
    })
}

/// Start a new risk day if `t` is past the current one: `sod = balance`.
pub fn day_roll(state: &RiskState, t: u64, balance: i128) -> RiskState {
    let day = day_of(t);
    if day > state.day_index {
        RiskState {
            day_index: day,
            sod: balance,
            ..*state
        }
    } else {
        *state
    }
}

/// Daily floor for a start-of-day balance: `sod - floor(sod * daily_bps / 10^4)`.
pub fn daily_floor(sod: i128, daily_bps: u32) -> Result<i128, MathError> {
    sod.checked_sub(mul_div_floor(sod, i128::from(daily_bps), BPS)?)
        .ok_or(MathError::Overflow)
}

/// Breach test at tick `ts` for `equity`.
///
/// If `ts` falls in a later day than the state's, that day has not rolled yet
/// and its start-of-day balance is the current realised `balance`.
/// The trailing floor is tested first.
pub fn test(
    state: &RiskState,
    params: &RiskParams,
    equity: i128,
    balance: i128,
    ts: u64,
) -> Result<Option<Breach>, MathError> {
    if equity < state.floor {
        return Ok(Some(Breach::Trailing));
    }
    let sod = if day_of(ts) == state.day_index {
        state.sod
    } else {
        balance
    };
    if equity < daily_floor(sod, params.daily_bps)? {
        return Ok(Some(Breach::Daily));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Demo Sprint parameters: start 1000, daily 3 %, trail 2 %.
    const PARAMS: RiskParams = RiskParams {
        start: 1000,
        daily_bps: 300,
        trail_bps: 200,
    };

    #[test]
    fn initial_state() {
        let s = initial(&PARAMS, 86_400 * 3 + 5).unwrap();
        assert_eq!(s.floor, 980);
        assert_eq!(s.hwm, 1000);
        assert_eq!(s.sod, 1000);
        assert_eq!(s.day_index, 3);
    }

    #[test]
    fn invalid_params() {
        let bad = RiskParams {
            trail_bps: 10_000,
            ..PARAMS
        };
        assert_eq!(initial(&bad, 0), Err(MathError::InvalidInput));
        let bad = RiskParams {
            daily_bps: 0,
            ..PARAMS
        };
        assert_eq!(initial(&bad, 0), Err(MathError::InvalidInput));
        let bad = RiskParams { start: 0, ..PARAMS };
        assert_eq!(initial(&bad, 0), Err(MathError::InvalidInput));
    }

    #[test]
    fn trailing_floor_locks_at_start() {
        let s = initial(&PARAMS, 0).unwrap();
        let s = trailing_lock(&s, &PARAMS, 1010).unwrap();
        assert_eq!((s.hwm, s.floor), (1010, 990));
        // A loss does not lower the floor.
        let s = trailing_lock(&s, &PARAMS, 995).unwrap();
        assert_eq!((s.hwm, s.floor), (1010, 990));
        // HWM >= start + 2 % locks the floor at start, and it stays there.
        let s = trailing_lock(&s, &PARAMS, 1050).unwrap();
        assert_eq!((s.hwm, s.floor), (1050, 1000));
        let s = trailing_lock(&s, &PARAMS, 1200).unwrap();
        assert_eq!(s.floor, 1000);
    }

    #[test]
    fn day_roll_only_forward() {
        let s = initial(&PARAMS, 10).unwrap();
        assert_eq!(day_roll(&s, 86_399, 900), s);
        let r = day_roll(&s, 86_400, 900);
        assert_eq!((r.day_index, r.sod), (1, 900));
        // Rolling again inside the same day is a no-op.
        assert_eq!(day_roll(&r, 86_400 * 2 - 1, 800), r);
    }

    #[test]
    fn daily_floor_rounds_up() {
        assert_eq!(daily_floor(1000, 300), Ok(970));
        // 3 % of 999 = 29.97 -> deduct 29 -> floor 970.
        assert_eq!(daily_floor(999, 300), Ok(970));
    }

    #[test]
    fn breach_test() {
        let s = initial(&PARAMS, 0).unwrap();
        // Daily floor 970 and trailing floor 980: 979 breaks the trailing floor.
        assert_eq!(test(&s, &PARAMS, 980, 1000, 10), Ok(None));
        assert_eq!(test(&s, &PARAMS, 979, 1000, 10), Ok(Some(Breach::Trailing)));
        // With a locked floor at 1000 and a high sod, the daily floor bites first.
        let s = RiskState {
            hwm: 1200,
            floor: 1000,
            day_index: 0,
            sod: 1200,
        };
        assert_eq!(test(&s, &PARAMS, 1164, 1200, 10), Ok(None));
        assert_eq!(test(&s, &PARAMS, 1163, 1200, 10), Ok(Some(Breach::Daily)));
        // On a later, not yet rolled day the daily floor uses the realised balance.
        assert_eq!(test(&s, &PARAMS, 1100, 1100, 86_400), Ok(None));
        assert_eq!(
            test(&s, &PARAMS, 1066, 1100, 86_400),
            Ok(Some(Breach::Daily))
        );
    }
}
