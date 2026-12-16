// Picks trades with foresight on the demo oracle's public series, for the
// showcase. No chain access here, so the search can be tested offline.

/**
 * The round trip that ends soonest among those that gain at least `want` and
 * never bring the equity near `floor`, whichever of the nearby ticks its two
 * orders fill at: the entry at `entry` or one tick later, the exit at `exit`
 * or up to two ticks later. Ticks are tick numbers (time / resolution).
 *
 * @param {object} o
 * @param {number} o.from first tick the entry may fill at
 * @param {number} o.balance balance before the trade
 * @param {number} o.floor equity that ends the account
 * @param {number} o.want least gain, after both fees
 * @param {number} o.notional size of the position
 * @param {number} o.fee fee per fill, as a fraction of the notional
 * @param {{ symbol: string }[]} o.markets
 * @param {(symbol: string, tick: number) => number} o.priceAt
 * @param {number} [o.horizon] ticks to look ahead
 * @param {number} [o.margin] distance the equity keeps from the floor
 */
export function bestWindow({ from, balance, floor, want, notional, fee, markets, priceAt, horizon = 240, margin = 4 }) {
  let best;
  for (const market of markets) {
    for (const side of ["long", "short"]) {
      const dir = side === "long" ? 1 : -1;
      for (let entry = from; entry < from + horizon; entry++) {
        const last = best ? best.exit - 1 : from + horizon;
        for (let exit = entry + 2; exit <= last; exit++) {
          const gain = worstGain(entry, exit);
          if (gain === undefined) break; // a longer hold passes the same bad tick
          if (gain >= want) {
            best = { market, side, entry, exit, gain };
            break;
          }
        }
      }

      /** Least gain over the possible fill ticks; undefined if the equity could come near the floor. */
      function worstGain(entry, exit) {
        let worst = Infinity;
        for (const e of [entry, entry + 1]) {
          const at = priceAt(market.symbol, e);
          for (let t = e; t <= exit + 2; t++) {
            const profit = (dir * notional * (priceAt(market.symbol, t) - at)) / at - notional * fee;
            if (balance + profit <= floor + margin) return undefined;
            if (t >= exit) worst = Math.min(worst, profit - notional * fee);
          }
        }
        return worst;
      }
    }
  }
  return best;
}
