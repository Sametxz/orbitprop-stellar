//! Pure, `no_std` math for OrdealProp. No soroban dependency.
//!
//! Every function is deterministic and checked: overflow returns
//! [`MathError::Overflow`] instead of wrapping or panicking. Rounding always
//! goes against the trader.

#![cfg_attr(not(test), no_std)]

pub mod engine;
pub mod fixed;
pub mod margin;
pub mod pnl;
pub mod risk;

/// Errors from ordeal-core math.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MathError {
    /// An intermediate or final value does not fit in `i128`.
    Overflow,
    /// Division by zero.
    DivByZero,
    /// An argument is outside its documented domain.
    InvalidInput,
}
