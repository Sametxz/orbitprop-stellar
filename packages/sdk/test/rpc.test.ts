import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseRpc, pickRpc, RPC_MAX_LAG_LEDGERS } from "../src/index.js";

test("the first RPC is kept unless it is down or behind", () => {
  assert.equal(chooseRpc([100, 100, 99]), 0);
  assert.equal(chooseRpc([100 - RPC_MAX_LAG_LEDGERS, 100]), 0); // within the lag
  assert.equal(chooseRpc([100 - RPC_MAX_LAG_LEDGERS - 1, 100, 100]), 1); // too far behind
  assert.equal(chooseRpc([undefined, 90, 100]), 2); // down; the next is behind
  assert.equal(chooseRpc([undefined, 100, 100]), 1);
  assert.equal(chooseRpc([undefined, undefined]), 0); // none answers: keep the configured one
});

test("a network without fallbacks is returned as it is, without a request", async () => {
  const n = { name: "x", rpcUrl: "http://127.0.0.1:9/rpc", networkPassphrase: "p" };
  assert.equal(await pickRpc(n), n);
});

test("unreachable fallbacks leave the configured RPC", async () => {
  const n = {
    name: "x",
    rpcUrl: "http://127.0.0.1:9/rpc",
    rpcFallbackUrls: ["http://127.0.0.1:10/rpc"],
    networkPassphrase: "p",
  };
  assert.equal((await pickRpc(n, 1_000)).rpcUrl, n.rpcUrl);
});
