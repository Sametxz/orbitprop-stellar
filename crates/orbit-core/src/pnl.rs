//! Profit and loss, equity and fill fees.
//!
//! Units: `notional` and all amounts are token base units (for example 7
//! decimals); prices share one fixed scale (for example 14 decimals). Only the
//! ratio `exit / entry` matters, so the price scale cancels out.

use crate::fixed::{div_floor, mul_div_ceil};
use crate::MathError;

/// Direction of a position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Long,
    Short,
}

impl Side {
    /// `+1` for long, `-1` for short.
    pub const fn sign(self) -> i128 {
        match self {
            Side::Long => 1,
            Side::Short => -1,
        }
    }

    pub const fn opposite(self) -> Side {
        match self {
            Side::Long => Side::Short,
            Side::Short => Side::Long,
        }
    }
}

/// Parts per million (fees).
pub const PPM: i128 = 1_000_000;

/// Unrealised or realised PnL of a position of `notional` opened at `entry`
/// and marked at `mark`:
///
/// `floor(sign * notional * (mark - entry) / entry)`
///
/// Rounding is toward negative infinity on both sides, so the trader never
/// receives the fractional unit. `notional >= 0` and `entry > 0`, `mark > 0`.
pub fn pnl(side: Side, notional: i128, entry: i128, mark: i128) -> Result<i128, MathError> {
    if notional < 0 || entry <= 0 || mark <= 0 {
        return Err(MathError::InvalidInput);
    }
    let diff = mark.checked_sub(entry).ok_or(MathError::Overflow)?;
    let signed = diff.checked_mul(side.sign()).ok_or(MathError::Overflow)?;
    div_floor(
        notional.checked_mul(signed).ok_or(MathError::Overflow)?,
        entry,
    )
}

/// A position marked at a price: the input to [`equity`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Marked {
    pub side: Side,
    pub notional: i128,
    pub entry: i128,
    pub mark: i128,
}

impl Marked {
    pub fn pnl(&self) -> Result<i128, MathError> {
        pnl(self.side, self.notional, self.entry, self.mark)
    }
}

/// `balance + Σ pnl(position)`.
pub fn equity<'a, I>(balance: i128, positions: I) -> Result<i128, MathError>
where
    I: IntoIterator<Item = &'a Marked>,
{
    positions.into_iter().try_fold(balance, |acc, p| {
        acc.checked_add(p.pnl()?).ok_or(MathError::Overflow)
    })
}

/// Fee charged on a fill: `ceil(notional * fee_ppm / 10^6)`.
pub fn fill_fee(notional: i128, fee_ppm: u32) -> Result<i128, MathError> {
    if notional < 0 || i128::from(fee_ppm) >= PPM {
        return Err(MathError::InvalidInput);
    }
    mul_div_ceil(notional, i128::from(fee_ppm), PPM)
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: i128 = 100_000_000_000_000; // 1.0 at 14 decimals

    #[test]
    fn long_and_short() {
        // 1000 notional, price 100 -> 110: long +100, short -100.
        assert_eq!(pnl(Side::Long, 1000, 100 * P, 110 * P), Ok(100));
        assert_eq!(pnl(Side::Short, 1000, 100 * P, 110 * P), Ok(-100));
        assert_eq!(pnl(Side::Long, 1000, 100 * P, 90 * P), Ok(-100));
        assert_eq!(pnl(Side::Short, 1000, 100 * P, 90 * P), Ok(100));
        assert_eq!(pnl(Side::Long, 1000, 100 * P, 100 * P), Ok(0));
    }

    #[test]
    fn rounding_goes_against_trader() {
        // Exact long PnL = 10 * 1 / 3 = 3.33 -> 3; short = -3.33 -> -4.
        assert_eq!(pnl(Side::Long, 10, 3, 4), Ok(3));
        assert_eq!(pnl(Side::Short, 10, 3, 4), Ok(-4));
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(pnl(Side::Long, -1, 1, 1), Err(MathError::InvalidInput));
        assert_eq!(pnl(Side::Long, 1, 0, 1), Err(MathError::InvalidInput));
        assert_eq!(pnl(Side::Long, 1, 1, 0), Err(MathError::InvalidInput));
        assert_eq!(fill_fee(1, 1_000_000), Err(MathError::InvalidInput));
    }

    #[test]
    fn equity_sums() {
        let ps = [
            Marked {
                side: Side::Long,
                notional: 1000,
                entry: 100 * P,
                mark: 110 * P,
            },
            Marked {
                side: Side::Short,
                notional: 500,
                entry: 50 * P,
                mark: 55 * P,
            },
        ];
        assert_eq!(equity(10_000, &ps), Ok(10_000 + 100 - 50));
        assert_eq!(equity(10_000, &[]), Ok(10_000));
    }

    #[test]
    fn fees_round_up() {
        // 0.045 % of 1_000_0000000 (1000 tokens at 7 dp) = 4_500_000.
        assert_eq!(fill_fee(10_000_000_000, 450), Ok(4_500_000));
        assert_eq!(fill_fee(1, 450), Ok(1));
        assert_eq!(fill_fee(0, 450), Ok(0));
        assert_eq!(fill_fee(1_000, 0), Ok(0));
    }
}
