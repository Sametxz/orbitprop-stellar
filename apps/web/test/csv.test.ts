import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, type Trade } from "@ordealprop/sdk";
import { csv, tradesCsv } from "../lib/csv.ts";

test("a value with a comma, a quote or a line end is quoted", () => {
  assert.equal(csv([["a", "1,5", 'say "no"', "two\nlines"], ["b", "", "x", "y"]]), 'a,"1,5","say ""no""","two\nlines"\r\nb,,x,y\r\n');
});

test("trades are written in full, and what is not known stays empty", () => {
  const P = 10n ** 14n;
  const known: Trade = { position: 3, market: 1, side: Side.Short, notional: 60_000_000_000n, entry: 1_467n * P + P / 2n, openedAt: 1_766_000_000n, exit: 1_498n * P, closedAt: 1_766_000_300n, realized: -1_271_800_000n, fees: 54_000_000n, reason: "stop-loss", txHash: "ab" };
  const { entry: _, openedAt: __, ...rest } = known;
  const old: Trade = { ...rest, position: 2, side: Side.Long, txHash: "" };
  const [head, first, second, end] = tradesCsv([known, old], ["BTC", "ETH"], 14).split("\r\n");
  assert.equal(head!.split(",").length, first!.split(",").length);
  assert.equal(first, "3,ETH,short,6000,2025-12-17T19:33:20.000Z,1467.5,2025-12-17T19:38:20.000Z,1498,-127.18,5.4,-132.58,stop-loss,ab");
  assert.equal(second, "2,ETH,long,6000,,,2025-12-17T19:38:20.000Z,1498,-127.18,5.4,-132.58,stop-loss,");
  assert.equal(end, "");
});
