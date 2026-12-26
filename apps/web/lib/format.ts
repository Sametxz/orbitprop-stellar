import { formatUnits, type Asset } from "@ordealprop/sdk";

/** Token amount with at most `dp` decimals shown (truncated, exact otherwise). */
export function tokens(v: bigint, dp = 2): string {
  const s = formatUnits(v);
  const [w, f = ""] = s.split(".");
  const frac = f.slice(0, dp).replace(/0+$/, "");
  const negative = w!.startsWith("-");
  const whole = BigInt(negative ? w!.slice(1) : w!).toLocaleString("en-US");
  // Nothing left to show (e.g. -0.001 at 2 decimals) is zero, not "-0".
  if (whole === "0" && !frac) return "0";
  return `${negative ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** Oracle price (14 decimals by default); smaller prices show more decimals. */
export function price(v: bigint, decimals = 14, dp = priceDigits(v, decimals)): string {
  const s = formatUnits(v, decimals);
  const [w, f = ""] = s.split(".");
  return `${BigInt(w!).toLocaleString("en-US")}.${f.padEnd(dp, "0").slice(0, dp)}`;
}

/** {@link price} as a person types it into a field: no commas. */
export const typed = (v: bigint, decimals = 14): string => price(v, decimals).replaceAll(",", "");

/** 103,412.50 / 2.315 / 0.23467 */
export function priceDigits(v: bigint, decimals = 14): number {
  const one = 10n ** BigInt(decimals);
  return v >= 100n * one ? 2 : v >= one ? 3 : 5;
}

/** A size in the asset itself: "0.0125". */
export function units(notional: bigint, at: bigint, decimals = 14): string {
  return (Number((notional * 10n ** BigInt(decimals)) / at) / 1e7).toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

/** An amount that stands among others: always two decimals, so that they line up. */
export function money(v: bigint): string {
  const cents = (v < 0n ? -v : v) / 100_000n;
  return `${v < 0n && cents > 0n ? "-" : ""}${(cents / 100n).toLocaleString("en-US")}.${String(cents % 100n).padStart(2, "0")}`;
}

/** {@link money} with a plus for a gain. */
export function signed(v: bigint): string {
  const s = money(v);
  return v > 0n && s !== "0.00" ? `+${s}` : s;
}

/** "+0.45%" */
export function signedPercent(v: number, digits = 2): string {
  // Too little to show has no sign either.
  const seen = Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  return `${seen > 0 ? "+" : ""}${seen.toFixed(digits)}%`;
}

export function assetLabel(a: Asset): string {
  return a.tag === "Other" ? a.values[0] : `${a.values[0].slice(0, 4)}…${a.values[0].slice(-4)}`;
}

export function short(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

export function clock(unix: bigint | number): string {
  return new Date(Number(unix) * 1000).toISOString().slice(11, 19) + " UTC";
}

/** "7 days", "5 minutes", "45 seconds": the largest unit that divides it. */
export function duration(secs: bigint | number): string {
  const n = Number(secs);
  for (const [size, unit] of [[86_400, "day"], [3_600, "hour"], [60, "minute"]] as const) {
    if (n >= size && n % size === 0) return `${n / size} ${unit}${n === size ? "" : "s"}`;
  }
  return `${n} second${n === 1 ? "" : "s"}`;
}

/** "16 Dec 2026, 14:05 UTC". */
export function dateTime(unix: bigint | number): string {
  const d = new Date(Number(unix) * 1000);
  return `${day(unix)}, ${d.toISOString().slice(11, 16)} UTC`;
}

/** "16 Dec 2026". */
export function day(unix: bigint | number): string {
  const d = new Date(Number(unix) * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
