//! Initial margin.
//!
//! A position of `notional` at leverage `lev` locks `ceil(notional / lev)`.
//! Rounding up makes margin stricter, which goes against the trader.

use crate::fixed::div_ceil;
use crate::MathError;

/// Highest leverage the core accepts. Programs may allow less.
pub const MAX_LEVERAGE: u32 = 100;

/// Margin locked by one position: `ceil(notional / leverage)`.
pub fn required_margin(notional: i128, leverage: u32) -> Result<i128, MathError> {
    if notional < 0 || leverage == 0 || leverage > MAX_LEVERAGE {
        return Err(MathError::InvalidInput);
    }
    div_ceil(notional, i128::from(leverage))
}

/// Sum of [`required_margin`] over `(notional, leverage)` pairs.
pub fn total_margin<I>(positions: I) -> Result<i128, MathError>
where
    I: IntoIterator<Item = (i128, u32)>,
{
    positions
        .into_iter()
        .try_fold(0i128, |acc, (notional, lev)| {
            acc.checked_add(required_margin(notional, lev)?)
                .ok_or(MathError::Overflow)
        })
}

/// True when `equity` covers the `required` margin.
pub fn covers(equity: i128, required: i128) -> bool {
    required <= equity
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_up() {
        assert_eq!(required_margin(1000, 5), Ok(200));
        assert_eq!(required_margin(1001, 5), Ok(201));
        assert_eq!(required_margin(1, 2), Ok(1));
        assert_eq!(required_margin(0, 2), Ok(0));
    }

    #[test]
    fn rejects_bad_leverage() {
        assert_eq!(required_margin(1, 0), Err(MathError::InvalidInput));
        assert_eq!(required_margin(1, 101), Err(MathError::InvalidInput));
        assert_eq!(required_margin(-1, 1), Err(MathError::InvalidInput));
    }

    #[test]
    fn totals() {
        assert_eq!(
            total_margin([(1000, 5), (1001, 5), (10, 2)]),
            Ok(200 + 201 + 5)
        );
        assert_eq!(total_margin([]), Ok(0));
        assert!(covers(406, 406));
        assert!(!covers(405, 406));
    }
}
