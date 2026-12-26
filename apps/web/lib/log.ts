// Everything that was written about an account, as lines to read: what its
// events say, each with the transaction that wrote it.

import { Breach, CancelReason, Side, type AccountHistory, type OrdealEvent } from "@ordealprop/sdk";
import { whyUnfilled } from "./errors.ts";
import { assetLabel, clock, price, short, signed, tokens } from "./format.ts";
import { orderTitle, positionTitle, type Known } from "./titles.ts";

export interface Line {
  id: string;
  /** When it was written on chain, in unix seconds. */
  at: number;
  /** The price it is about, by the time of that price: often minutes before. */
  tick?: bigint;
  text: string;
  /** What a closed position made or lost, after fees. */
  net?: bigint;
  /** It did not go as it was asked for. */
  refused?: boolean;
  tx: string;
}

const CANCELLED: Partial<Record<CancelReason, string>> = {
  [CancelReason.User]: "was cancelled",
  [CancelReason.Halt]: "was cancelled by the halt",
  [CancelReason.Expired]: "was cancelled as the account expired",
};

/** Newest first. `events` as `accountHistory` read them, oldest first. */
export function logOf(events: readonly OrdealEvent[], history: Pick<AccountHistory, "fills" | "orders" | "trades" | "unfilled">, known: Omit<Known, "history">): Line[] {
  const k: Known = { ...known, history };
  const px = (v: bigint) => price(v, known.decimals);
  const orderOf = (id: number) => {
    const req = history.orders.get(id);
    return req ? orderTitle(req, k) : `Order #${id}`;
  };
  const out: Line[] = [];
  for (const { source, event, meta } of events) {
    if (source !== "venue") continue;
    const line = (text: string, more: Partial<Line> = {}) => out.push({ id: meta.id, at: meta.closedAt, text, tx: meta.txHash, ...more });
    switch (event.name) {
      case "AccountOpened":
        line("Account opened");
        break;
      case "OrderPlaced":
        if (event.data.req) line(`${orderTitle(event.data.req, k)}: placed, counts from the ${clock(event.data.active_from ?? 0n)} price on`);
        break;
      case "IntentQueued":
        if (event.data.req?.tag === "Place") line(`${orderTitle(event.data.req.values[0], k)}: sent while the account was behind, and counts as of then`);
        else line("A cancel was sent while the account was behind, and counts as of then");
        break;
      case "IntentRejected": {
        const u = history.unfilled.find((x) => x.order === undefined && x.at === event.data.at && x.txHash === meta.txHash);
        line(`${u?.req ? orderTitle(u.req, k) : "A request that had waited"}: refused when its turn came. ${whyUnfilled(u?.reason ?? "")}`, { refused: true });
        break;
      }
      case "OrderTriggered":
        line(`${orderOf(event.data.order ?? 0)}: ${px(event.data.price ?? 0n)} reached it, so it fills at the next price`, { tick: event.data.tick });
        break;
      case "OrderFilled": {
        const { position = 0, closing, price: at = 0n, notional = 0n, fee = 0n, tick } = event.data;
        const what = positionTitle(position, k);
        if (!closing) line(`${what} opened at ${px(at)}, ${tokens(notional)} USD, fee ${tokens(fee, 4)}`, { tick });
        else {
          const trade = history.trades.find((t) => t.position === position);
          const net = trade && trade.realized - trade.fees;
          line(`${what} closed at ${px(at)}${net === undefined ? "" : `, ${signed(net)} after fees`}`, { tick, net });
        }
        break;
      }
      case "CancelAccepted":
        line(`${orderOf(event.data.order ?? 0)}: cancel accepted, counts from the ${clock(event.data.cancel_from ?? 0n)} price on`);
        break;
      case "OrderCancelled": {
        const { order = 0, reason, tick } = event.data;
        // With its position goes an exit that is of no more use: the close itself is told.
        if (reason === undefined || reason === CancelReason.PositionGone) break;
        const why = CANCELLED[reason];
        line(why ? `${orderOf(order)} ${why}` : `${orderOf(order)} did not fill. ${whyUnfilled(reason === CancelReason.Margin ? "margin" : "no-price")}`, { tick, refused: !why });
        break;
      }
      case "TickGap":
        line(`No ${assetLabel(known.markets[event.data.market ?? 0]!.asset)} price was published for ${clock(event.data.tick ?? 0n)}`, { tick: event.data.tick });
        break;
      case "AccountHalted":
        line(`Equity of ${tokens(event.data.equity ?? 0n)} was below ${event.data.breach === Breach.Daily ? "the day’s loss limit" : "the max-loss floor"}: the account was halted`, { tick: event.data.tick, refused: true });
        break;
      case "AccountExpired":
        line("Nobody had used the account for too long, so it ended", { tick: event.data.tick, refused: true });
        break;
      case "DelegateSet":
        line(`The key ${short(event.data.key ?? "")} may trade this account until ledger ${event.data.until_ledger?.toLocaleString("en-US")}`);
        break;
      case "DelegateRevoked":
        line("The other key may trade this account no more");
        break;
    }
  }
  return out.reverse();
}
