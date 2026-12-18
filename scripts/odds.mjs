#!/usr/bin/env node
// What is a challenge worth to somebody with no skill? Plays traders who trade
// at random, on prices that move at random, under the rules in
// config/products.toml, and compares the payout they get on average with the
// fee. Where the payout is the larger, whoever sells the plan loses money to
// people who know nothing. Offline: reads no network, signs nothing.
//
//   node scripts/odds.mjs [challenges per line]     # 20000 unless given
//
// The model is in scripts/lib/odds.mjs. It leaves out what would make the
// answer exact: real markets jump and trend, and a trader may hold several
// positions. Take the figures as sizes, not as odds to bet on.

import { readFileSync } from "node:fs";
import { parseToml } from "./lib/toml.mjs";
import { odds, planOf } from "./lib/odds.mjs";

const GAMES = Number(process.argv[2] ?? 20_000);
if (!Number.isInteger(GAMES) || GAMES < 100) throw new Error("give a whole number of challenges, 100 or more");
/** 0.15 % from one 5-minute price to the next, about 49 % a year: BTC in an ordinary year. */
const MARKET = { step: 0.0015, perDay: 288 };

const products = Object.values(parseToml(readFileSync(new URL("../config/products.toml", import.meta.url), "utf8"))).filter((p) => p.oracle === "reflector");
const plans = products.map((p) => ({ name: p.name, ...planOf(p) }));
const rules = ({ trail, daily, fee, targets }) => JSON.stringify({ trail, daily, fee, targets });
if (plans.some((p) => rules(p) !== rules(plans[0]))) throw new Error("the plans no longer share their rules: play each alone");

const percent = (x) => `${(100 * x).toFixed(1)} %`;
console.log(`${GAMES} challenges for each leverage, no skill, 0.15 % a price:\n`);
console.log(["leverage", "phase 1", "funded", "whole cap", "days", ...plans.map((p) => `${p.name} (fee ${p.price})`)].join(" | "));
for (const leverage of [1, 2, 3, 5]) {
  const o = odds(plans[0], leverage, MARKET, GAMES);
  console.log([`${leverage}x`, percent(o.phase1), percent(o.funded), percent(o.paid), o.days?.toFixed(0) ?? "-", ...plans.map((p) => (o.paid * p.cap).toFixed(0))].join(" | "));
}
console.log("\nThe last columns are the average payout of one challenge, in test USDC, for who holds out for the whole cap.");
