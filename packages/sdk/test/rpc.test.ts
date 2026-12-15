import assert from "node:assert/strict";
import { test } from "node:test";
import { pickRpc } from "../src/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const n = {
  name: "x",
  rpcUrl: "https://primary",
  rpcFallbackUrls: ["https://second", "https://third"],
  networkPassphrase: "p",
};

/** A fake probe: each URL's answer, after an optional delay. */
const fake =
  (answers: Record<string, boolean>, delays: Record<string, number> = {}) =>
  async (url: string) => {
    await sleep(delays[url] ?? 0);
    return answers[url] ?? false;
  };

test("the configured RPC is kept while it serves the network", async () => {
  const r = await pickRpc(n, 1_000, fake({ "https://primary": true, "https://second": true, "https://third": true }));
  assert.equal(r.rpcUrl, "https://primary");
});

test("a working primary is not kept waiting for a slow fallback", async () => {
  const t0 = Date.now();
  const r = await pickRpc(n, 1_000, fake({ "https://primary": true }, { "https://third": 2_000 }));
  assert.equal(r.rpcUrl, "https://primary");
  assert.ok(Date.now() - t0 < 1_000);
});

test("the first fallback that serves the network replaces a failing primary", async () => {
  assert.equal((await pickRpc(n, 1_000, fake({ "https://third": true }))).rpcUrl, "https://third");
  assert.equal((await pickRpc(n, 1_000, fake({ "https://second": true, "https://third": true }))).rpcUrl, "https://second");
});

test("none serving keeps the configured RPC", async () => {
  assert.equal((await pickRpc(n, 1_000, fake({}))).rpcUrl, "https://primary");
});

test("a network without fallbacks is returned as it is, without a request", async () => {
  const one = { name: "x", rpcUrl: "http://127.0.0.1:9/rpc", networkPassphrase: "p" };
  assert.equal(await pickRpc(one), one);
});

test("unreachable fallbacks leave the configured RPC", async () => {
  const two = { ...n, rpcUrl: "http://127.0.0.1:9/rpc", rpcFallbackUrls: ["http://127.0.0.1:10/rpc"] };
  assert.equal((await pickRpc(two, 1_000)).rpcUrl, two.rpcUrl);
});
