// An account's closed trades as a file for a spreadsheet or a tax tool.

import { Side, formatUnits, type Trade } from "@ordealprop/sdk";

/** Rows as CSV, with Windows line ends as RFC 4180 has them. */
export const csv = (rows: ReadonlyArray<readonly string[]>): string =>
  rows.map((r) => r.map((v) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(",") + "\r\n").join("");

const HEAD = ["position", "market", "side", "size_usd", "opened_utc", "entry", "closed_utc", "exit", "profit_before_fees", "fees", "result", "closed_by", "transaction"];

const time = (unix: bigint | undefined) => (unix === undefined ? "" : new Date(Number(unix) * 1000).toISOString());

/** Every figure in full, as the contract counts it. What is not known is left empty. */
export function tradesCsv(trades: readonly Trade[], markets: readonly string[], decimals: number): string {
  return csv([
    HEAD,
    ...trades.map((t) => [
      String(t.position),
      markets[t.market] ?? String(t.market),
      t.side === Side.Long ? "long" : "short",
      formatUnits(t.notional),
      time(t.openedAt),
      t.entry === undefined ? "" : formatUnits(t.entry, decimals),
      time(t.closedAt),
      formatUnits(t.exit, decimals),
      formatUnits(t.realized),
      formatUnits(t.fees),
      formatUnits(t.realized - t.fees),
      t.reason,
      t.txHash,
    ]),
  ]);
}
