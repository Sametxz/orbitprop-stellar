//! Checked fixed-point helpers over `i128`.
//!
//! Every helper is explicit about its rounding direction. Callers pick the
//! direction that goes against the trader; see the `pnl`, `margin` and `risk`
//! modules.

use crate::MathError;

/// Rounding direction for divisions and rescaling.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rounding {
    /// Toward negative infinity.
    Floor,
    /// Toward positive infinity.
    Ceil,
}

/// `a / d`, rounded toward negative infinity.
pub fn div_floor(a: i128, d: i128) -> Result<i128, MathError> {
    if d == 0 {
        return Err(MathError::DivByZero);
    }
    let q = a.checked_div(d).ok_or(MathError::Overflow)?;
    let r = a.checked_rem(d).ok_or(MathError::Overflow)?;
    // Truncation rounded toward zero; step down when the exact quotient is negative.
    if r != 0 && ((r < 0) != (d < 0)) {
        q.checked_sub(1).ok_or(MathError::Overflow)
    } else {
        Ok(q)
    }
}

/// `a / d`, rounded toward positive infinity.
pub fn div_ceil(a: i128, d: i128) -> Result<i128, MathError> {
    if d == 0 {
        return Err(MathError::DivByZero);
    }
    let q = a.checked_div(d).ok_or(MathError::Overflow)?;
    let r = a.checked_rem(d).ok_or(MathError::Overflow)?;
    // Truncation rounded toward zero; step up when the exact quotient is positive.
    if r != 0 && ((r < 0) == (d < 0)) {
        q.checked_add(1).ok_or(MathError::Overflow)
    } else {
        Ok(q)
    }
}

/// `a / d` with the given rounding.
pub fn div_round(a: i128, d: i128, rounding: Rounding) -> Result<i128, MathError> {
    match rounding {
        Rounding::Floor => div_floor(a, d),
        Rounding::Ceil => div_ceil(a, d),
    }
}

/// `a * b / d`, rounded toward negative infinity. Errors if `a * b` overflows.
pub fn mul_div_floor(a: i128, b: i128, d: i128) -> Result<i128, MathError> {
    div_floor(a.checked_mul(b).ok_or(MathError::Overflow)?, d)
}

/// `a * b / d`, rounded toward positive infinity. Errors if `a * b` overflows.
pub fn mul_div_ceil(a: i128, b: i128, d: i128) -> Result<i128, MathError> {
    div_ceil(a.checked_mul(b).ok_or(MathError::Overflow)?, d)
}

/// `10^exp` as `i128`. `10^38` is the largest power that fits.
pub fn pow10(exp: u32) -> Result<i128, MathError> {
    10i128.checked_pow(exp).ok_or(MathError::Overflow)
}

/// Rescale `value` from `from` decimals to `to` decimals.
///
/// Scaling up is exact (or overflows). Scaling down loses digits and rounds
/// in the given direction.
pub fn rescale(value: i128, from: u32, to: u32, rounding: Rounding) -> Result<i128, MathError> {
    if to >= from {
        value
            .checked_mul(pow10(to - from)?)
            .ok_or(MathError::Overflow)
    } else {
        div_round(value, pow10(from - to)?, rounding)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn div_floor_signs() {
        assert_eq!(div_floor(7, 2), Ok(3));
        assert_eq!(div_floor(-7, 2), Ok(-4));
        assert_eq!(div_floor(7, -2), Ok(-4));
        assert_eq!(div_floor(-7, -2), Ok(3));
        assert_eq!(div_floor(6, 3), Ok(2));
        assert_eq!(div_floor(-6, 3), Ok(-2));
        assert_eq!(div_floor(0, 5), Ok(0));
    }

    #[test]
    fn div_ceil_signs() {
        assert_eq!(div_ceil(7, 2), Ok(4));
        assert_eq!(div_ceil(-7, 2), Ok(-3));
        assert_eq!(div_ceil(7, -2), Ok(-3));
        assert_eq!(div_ceil(-7, -2), Ok(4));
        assert_eq!(div_ceil(-6, 3), Ok(-2));
    }

    #[test]
    fn errors() {
        assert_eq!(div_floor(1, 0), Err(MathError::DivByZero));
        assert_eq!(div_ceil(1, 0), Err(MathError::DivByZero));
        assert_eq!(div_floor(i128::MIN, -1), Err(MathError::Overflow));
        assert_eq!(mul_div_floor(i128::MAX, 2, 3), Err(MathError::Overflow));
        assert_eq!(pow10(39), Err(MathError::Overflow));
        assert_eq!(pow10(38), Ok(10i128.pow(38)));
    }

    #[test]
    fn mul_div() {
        assert_eq!(mul_div_floor(10, 3, 4), Ok(7));
        assert_eq!(mul_div_ceil(10, 3, 4), Ok(8));
        assert_eq!(mul_div_floor(-10, 3, 4), Ok(-8));
        assert_eq!(mul_div_ceil(-10, 3, 4), Ok(-7));
    }

    #[test]
    fn rescale_up_and_down() {
        // 1.5 with 7 decimals -> 14 decimals.
        assert_eq!(
            rescale(15_000_000, 7, 14, Rounding::Floor),
            Ok(150_000_000_000_000)
        );
        assert_eq!(rescale(123_456, 4, 2, Rounding::Floor), Ok(1_234));
        assert_eq!(rescale(123_456, 4, 2, Rounding::Ceil), Ok(1_235));
        assert_eq!(rescale(-123_456, 4, 2, Rounding::Floor), Ok(-1_235));
        assert_eq!(rescale(42, 3, 3, Rounding::Ceil), Ok(42));
        assert_eq!(rescale(1, 0, 39, Rounding::Floor), Err(MathError::Overflow));
    }
}
