import { TxPendingError, formatUnits, type Asset } from "@orbitprop/sdk";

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

/** Oracle price (14 decimals by default) shown with `dp` decimals. */
export function price(v: bigint, decimals = 14, dp = 2): string {
  const s = formatUnits(v, decimals);
  const [w, f = ""] = s.split(".");
  return `${BigInt(w!).toLocaleString("en-US")}.${f.padEnd(dp, "0").slice(0, dp)}`;
}

export function signed(v: bigint, dp = 2): string {
  const s = tokens(v, dp);
  return v > 0n && s !== "0" ? "+" + s : s;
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

export function errorText(e: unknown): string {
  if (e instanceof TxPendingError) {
    return `Sent, but not confirmed yet (tx ${e.hash.slice(0, 10)}…). It may still land; wait before trying again.`;
  }
  return e instanceof Error ? e.message : String(e);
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
