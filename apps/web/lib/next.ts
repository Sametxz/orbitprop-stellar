// What a challenge has come to, or asks of its owner next, in words.

import { Breach, Stage, Status, isOver, type AccountHistory, type AccountView, type Challenge, type Evaluation, type Product } from "@ordealprop/sdk";
import { percent } from "./catalog.ts";
import { clock, dateTime, day, duration, tokens } from "./format.ts";
import type { Standing } from "./standing.ts";

export type Next =
  /** It is over. `record`: the end can still be written on chain, which gives the reserve back to the vault. */
  | { kind: "ended"; text: string; record: boolean }
  /**
   * Funded. `text` says what a claim waits for, or how it is worked out. While payouts are closed, `opens` is the
   * balance at which they open (nothing is owed before), and `also` what a claim waits for besides. `paid` is what
   * the challenge has paid so far.
   */
  | { kind: "funded"; owed: bigint; paid: bigint; ready: boolean; text?: string; expired?: string; opens?: bigint; also?: string }
  /** The stage is passed, and its owner can go on. */
  | { kind: "passed"; title: string; go: string }
  /** The target is reached, and something still has to happen first. */
  | { kind: "reached"; text: string };

export interface Told {
  product: Product;
  challenge: Challenge;
  evaluation: Evaluation;
  view: Pick<AccountView, "as_of" | "state">;
  s: Standing;
  history?: Pick<AccountHistory, "halt" | "expired">;
  /** The reader owns it. */
  mine: boolean;
  /** What rewards are paid in. */
  asset: string;
}

/** Nothing while the owner only has to trade on, and for a visitor of a challenge that runs. */
export function nextOf({ product, challenge: c, evaluation, view, s, history, mine, asset }: Told): Next | undefined {
  const { stage, actions } = evaluation;
  if (isOver(stage)) {
    const paid = c.paid > 0n ? ` It had paid ${tokens(c.paid)} ${asset} before.` : "";
    return { kind: "ended", text: endOf(stage, product, history) + paid, record: mine && actions.includes("release") };
  }
  const busy = view.state.positions.length + view.state.orders.length > 0;
  if (stage === Stage.Funded) {
    // The contract's "claimable" is what a claim would pay once the max-loss floor stands at the start. Until it
    // does (the standing then has a balance at which payouts open), the contract owes nothing: its claim and its
    // release count with due(), which is 0 until then.
    const opens = s.target;
    const owed = opens === undefined ? (evaluation.metrics.find((m) => m.label === "claimable")?.value ?? 0n) : 0n;
    const gapEnds = (c.last_claim_at > c.funded_at ? c.last_claim_at : c.funded_at) + product.rules.claim_gap_secs;
    const waits: string[] = [];
    if (view.as_of < gapEnds) waits.push(`it is ${dateTime(gapEnds)}`);
    if (busy) waits.push("every position and order is closed");
    const ready = actions.includes("claim") && owed > 0n;
    const who = mine ? "You" : "The trader";
    const also = waits.length > 0 ? `A claim also waits until ${list(waits)}.` : undefined;
    const text = ready
      ? undefined
      : c.reserved === 0n
        ? `${who} ${mine ? "have" : "has"} received the most this challenge can pay.`
        : opens !== undefined
          ? `Nothing is owed until payouts open at a balance of ${tokens(opens)}.${also ? ` ${also}` : ""}`
          : owed === 0n
            ? `${who} ${mine ? "earn" : "earns"} ${percent(product.rules.split_bps)} of simulated profit above a balance of ${tokens(s.start + (s.start * BigInt(product.rules.buffer_bps) + 9_999n) / 10_000n)}, up to the ${tokens(c.reserved)} ${asset} still reserved.`
            : waits.length > 0
              ? `${who} can claim once ${list(waits)}.`
              : "The account is catching up with the latest prices.";
    const expired = view.state.status === Status.Expired ? `${unused(product)}, so the account ended. ${mine ? "Your" : "The trader’s"} last reward can still be claimed.` : undefined;
    return { kind: "funded", owed, paid: c.paid, ready, text, expired, ...(opens === undefined ? {} : { opens, also }) };
  }
  if (!mine) return undefined;
  if (actions.includes("progress")) {
    return stage === Stage.Phase1
      ? { kind: "passed", title: "Phase 1 is passed.", go: "Go to phase 2" }
      : { kind: "passed", title: "Both phases are passed.", go: "Open the funded account" };
  }
  if ((s.target ?? 0n) > s.balance) return undefined;
  return {
    kind: "reached",
    text: busy ? "The target is reached. Close every position and order to move on." : "The target is reached. The account is catching up with the latest prices.",
  };
}

function endOf(stage: Stage, product: Product, h: Told["history"]): string {
  const at = (t: bigint) => `${day(t)} at ${clock(t)}`;
  if (stage === Stage.Expired) return `${unused(product)}, so the account ended${h?.expired ? ` on ${at(h.expired.tick)}` : ""}.`;
  if (!h?.halt) return "The account’s equity fell below a loss limit, and it was halted.";
  const { tick, equity, breach } = h.halt;
  return `On ${at(tick)} the account’s equity, ${tokens(equity)}, was below ${breach === Breach.Daily ? "that day’s loss limit" : "its max-loss floor"}, and it was halted.`;
}

/** Why an account expired. */
const unused = (product: Product) => `No order was placed or cancelled for ${duration(product.limits.idle_secs)}`;

const list = (parts: string[]) => (parts.length < 3 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);
