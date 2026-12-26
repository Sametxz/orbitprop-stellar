import { OrdealError, TxPendingError } from "@ordealprop/sdk";

/** What contract and purchase errors mean for the person who caused them. */
const TEXT: Record<string, string> = {
  "prop_challenge:ProductInactive": "This plan is not on sale right now.",
  "prop_challenge:InsufficientLiquidity": "Sold out: the vault cannot set aside this plan’s maximum reward right now.",
  "prop_challenge:NotFlat": "Close every position and cancel every order first.",
  "prop_challenge:TargetNotMet": "The profit target is not reached yet.",
  "prop_challenge:AccountBehind": "The account has to catch up with the latest prices first.",
  "prop_challenge:FloorNotLocked": "Payouts open once the account’s max-loss floor has reached its starting balance.",
  "prop_challenge:ClaimTooEarly": "The time between two payouts has not passed yet.",
  "prop_challenge:NothingToClaim": "There is nothing to claim right now.",
  "prop_challenge:NotTrader": "This challenge belongs to another address.",
  "venue:AccountNotFound": "There is no account with this number.",
  "venue:NotActive": "This account has ended and takes no more orders.",
  "venue:Expired": "This account has ended: too long without an order. It takes no more.",
  "venue:InvalidAmount": "The size is not one the venue accepts.",
  "venue:TooManyOrders": "The account holds 12 orders, the most it can. Exits that were replaced count among them until the next price is known: try again after it.",
  "venue:SlotsFull": "No position is free: open ones and waiting entries each take one, up to the number your plan allows.",
  "venue:ClosePending": "That position is already closing.",
  "venue:CancelPending": "That order is already being cancelled.",
  "venue:OrderNotFound": "That order no longer exists: it filled or was cancelled.",
  "venue:PositionNotFound": "That position no longer exists.",
  "venue:QueueFull": "Too many orders are waiting. Bring the account up to date first.",
  "venue:InvalidPrice": "That price is out of range.",
  "venue:BracketsCrossed": "The stop loss and the take profit are on the wrong sides of each other.",
  "venue:NotOwner": "This account belongs to another address.",
  "payment:NoMarketData": "The exchange could not be reached for a price. Try again in a moment.",
  "payment:NoMarket": "There are not enough offers for this amount right now.",
  "payment:PriceMoved": "The price moved past your limit, so nothing was spent. Try again at the new price.",
  "payment:NotEnoughXlm": "Not enough XLM for this purchase.",
  "payment:Unfunded": "This address has no XLM yet.",
  "payment:TxExpired": "It did not reach the network in time, so nothing was spent. Try again.",
  "payment:StaleAccount": "Another transaction from your address went first. Try again.",
  "payment:NotSigned": "The wallet did not return the swap it was given, so nothing was spent. Try again.",
  "wallet:OtherTransaction": "The wallet returned a different transaction from the one it was given, so nothing was sent.",
  "wallet:WrongSignature": "The wallet signed with another account or for another network. Check both in the wallet and try again.",
};

/** Why an entry was cancelled or refused without a fill, as a sentence. */
export const whyUnfilled = (reason: string): string =>
  reason === "margin"
    ? "Not enough margin was free when its turn came: open positions, and the orders before it, come first."
    : reason === "no-price"
      ? "No price arrived in time."
      : errorText(new OrdealError("venue", reason));

/** What the stellar SDK throws when the RPC is down or turns requests away; it reports a failed lookup as a missing account. */
const NO_ANSWER = /failed to fetch|fetch failed|network ?error|timeout|timed out|status code (408|429|5\d\d)|account not found/i;

/** An error as a sentence. `sending`: it stopped something the reader asked for, and not a reading that is tried again. */
export function errorText(e: unknown, sending = false): string {
  if (e instanceof TxPendingError) {
    return `Sent, but not confirmed yet (transaction ${e.hash.slice(0, 10)}…). It may still land, so wait before trying again.`;
  }
  if (e instanceof OrdealError) {
    const known = TEXT[`${e.contract}:${e.code}`];
    if (known) return known;
    if (e.code === "TxExpired") return "It did not reach the network in time, so nothing changed. Try again.";
    if (e.code === "SendFailed" && /insufficient_balance/.test(e.detail ?? "")) return "Not enough XLM for the network fee.";
    if (e.code === "SendFailed" && /insufficient_fee/.test(e.detail ?? "")) return "The network is busy and asks for a higher fee than was offered, so nothing changed. Try again in a moment.";
    if (e.code === "SendFailed" || e.code === "TxFailed") return "The network did not accept the transaction, and nothing changed. Try again.";
    if (e.code === "AsksForMore") return "This would have let a contract do more in your name than you asked for, so nothing was signed.";
    if (e.code === "FeeTooHigh") return "The network asks far more for this than it should cost, so nothing was signed. That happens while the test network is full, and passes: try again in an hour or so.";
    if (e.code === "ClockWrong") return "This computer’s clock is more than a day behind. Set its date and time, then try again.";
    if (e.code === "CalledContractFailed") return "A contract that this one relies on, the token for instance, refused, so nothing was signed.";
    // A simulation's log is long and meant for developers.
    if (e.code === "SimulationFailed") return "The contract refused this call, and nothing was sent.";
  }
  // An error that the RPC itself answers with is a plain object.
  const said = typeof e === "string" ? e : (e as { message?: unknown } | undefined)?.message;
  const text = typeof said === "string" && said ? said : "Something went wrong, and no reason was given.";
  // Its answer is a page of JSON.
  if (/^friendbot 429/.test(text)) return "The friendbot, which gives free test XLM, takes no more requests for now. Try again in a few minutes.";
  if (/^friendbot \d/.test(text)) return "The friendbot, which gives free test XLM, refused. Try again in a moment.";
  if (NO_ANSWER.test(text)) {
    return sending ? "The Stellar RPC did not answer, so this did not go through. Try again." : "The Stellar RPC did not answer. Check your connection; the page keeps trying.";
  }
  return text;
}
