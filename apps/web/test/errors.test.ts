import assert from "node:assert/strict";
import test from "node:test";
import { OrdealError } from "@ordealprop/sdk";
import { errorText } from "../lib/errors.ts";

test("an RPC that does not answer is named as the reason, whatever the SDK calls it", () => {
  for (const e of [
    new TypeError("Failed to fetch"),
    new TypeError("fetch failed"),
    new Error("Network Error"),
    new Error("timeout of 15000ms exceeded"),
    new Error("Request failed with status code 503"),
    new Error("Request failed with status code 429"),
    new Error("Account not found: GABC"),
  ]) {
    assert.match(errorText(e), /RPC did not answer.*keeps trying/, e.message);
    // What the reader asked for is not tried again by itself.
    assert.match(errorText(e, true), /did not go through\. Try again/, e.message);
  }
  assert.equal(errorText(new Error("Request failed with status code 400")), "Request failed with status code 400");
});

test("an error that is a plain object is told with its own message", () => {
  assert.equal(errorText({ code: -32603, message: "could not read the ledger" }), "could not read the ledger");
  assert.equal(errorText("declined"), "declined");
  for (const e of [undefined, null, {}, 7, new Error("")]) assert.equal(errorText(e), "Something went wrong, and no reason was given.");
});

test("a friendbot that refuses is told in words, not with its JSON", () => {
  assert.match(errorText(new Error('friendbot 429: {"type":"https://stellar.org/horizon-errors/rate_limit_exceeded"'), true), /^The friendbot.*few minutes\.$/);
  assert.match(errorText(new Error("friendbot 400: {}"), true), /^The friendbot.*refused/);
});

test("a busy network is not told as an empty wallet", () => {
  const refused = (result: string) => errorText(new OrdealError("venue", "SendFailed", result));
  assert.match(refused("tx_insufficient_fee"), /network is busy/);
  assert.match(refused("tx_insufficient_balance"), /Not enough XLM/);
  assert.match(refused("tx_bad_seq"), /did not accept the transaction/);
});

test("what was not signed for the reader's own protection says so, without the contract's words", () => {
  for (const [code, reason] of [
    ["AsksForMore", /do more in your name than you asked for/],
    ["FeeTooHigh", /far more for this than it should cost/],
    ["CalledContractFailed", /relies on/],
  ] as const) {
    const text = errorText(new OrdealError("prop_challenge", code, "transfer(G…, 999999)"));
    assert.match(text, reason);
    assert.match(text, /nothing was signed/);
    assert.doesNotMatch(text, /transfer/);
  }
  assert.match(errorText(new OrdealError("venue", "ClockWrong", "…")), /clock is more than a day behind/);
});
