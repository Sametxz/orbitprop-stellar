/** Decimals of SAC tokens (fees, balances, notionals). */
export const TOKEN_DECIMALS = 7;

/** Parse a decimal string ("12.5") into integer units. Rejects excess precision. */
export function toUnits(amount: string, decimals: number = TOKEN_DECIMALS): bigint {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new RangeError(`not a decimal amount: ${amount}`);
  const [, neg, whole, frac = ""] = m;
  if (frac.length > decimals) throw new RangeError(`more than ${decimals} decimals: ${amount}`);
  const v = BigInt(whole + frac.padEnd(decimals, "0"));
  return neg ? -v : v;
}

/** Format integer units as a decimal string, dropping trailing zeros (exact, no rounding). */
export function formatUnits(value: bigint, decimals: number = TOKEN_DECIMALS): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const s = abs.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
