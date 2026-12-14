import { formatUnits, type Asset } from "@orbitprop/sdk";

/** Token amount with at most `dp` decimals shown (truncated, exact otherwise). */
export function tokens(v: bigint, dp = 2): string {
  const s = formatUnits(v);
  const [w, f = ""] = s.split(".");
  const frac = f.slice(0, dp).replace(/0+$/, "");
  return `${Number(w).toLocaleString("en-US")}${frac ? "." + frac : ""}`.replace("-0", "-0");
}

/** Oracle price (14 decimals by default) shown with `dp` decimals. */
export function price(v: bigint, decimals = 14, dp = 2): string {
  const s = formatUnits(v, decimals);
  const [w, f = ""] = s.split(".");
  return `${Number(w).toLocaleString("en-US")}.${f.padEnd(dp, "0").slice(0, dp)}`;
}

export function signed(v: bigint, dp = 2): string {
  return (v > 0n ? "+" : "") + tokens(v, dp);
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
  return e instanceof Error ? e.message : String(e);
}
