import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Side, type AccountInfo, type Deployment, type Network } from "@orbitprop/sdk";
import { createServer } from "../src/server.js";
import { OrbitTools, parseAmount, parseId, resolveMarket, sideOf } from "../src/tools.js";

const network = {
  name: "unit",
  rpcUrl: "http://127.0.0.1:9/rpc",
  networkPassphrase: "Test SDF Network ; September 2015",
} as unknown as Network;
const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const deployment = {
  network: "unit",
  contracts: { venue: { id: C }, prop_challenge: { id: C, token: C, products: {} } },
} as unknown as Deployment;

const info = {
  markets: [
    { asset: { tag: "Other", values: ["BTC"] }, leverage: 5 },
    { asset: { tag: "Other", values: ["ETH"] }, leverage: 5 },
  ],
} as unknown as AccountInfo;

test("ids, amounts and sides are parsed strictly", () => {
  assert.equal(parseId("42", "account"), 42n);
  assert.equal(parseId(7, "account"), 7n);
  assert.throws(() => parseId("-1", "account"), /whole number/);
  assert.throws(() => parseId("1e3", "account"), /whole number/);
  assert.equal(parseAmount("100", 7, "notional"), 1_000_000_000n);
  assert.equal(parseAmount("0.5", 7, "notional"), 5_000_000n);
  assert.throws(() => parseAmount("0", 7, "notional"), /above zero/);
  assert.throws(() => parseAmount("-5", 7, "notional"), /positive decimal/);
  assert.throws(() => parseAmount("1.123456789", 7, "notional"), /more than 7 decimals/);
  assert.equal(sideOf("Long"), Side.Long);
  assert.equal(sideOf("sell"), Side.Short);
  assert.throws(() => sideOf("up"), /long" or "short/);
});

test("markets resolve by symbol or index, and unknown ones list the choices", () => {
  assert.equal(resolveMarket(info, "eth"), 1);
  assert.equal(resolveMarket(info, "0"), 0);
  assert.equal(resolveMarket(info, 1), 1);
  assert.throws(() => resolveMarket(info, "SOL"), /0=BTC, 1=ETH/);
  assert.throws(() => resolveMarket(info, 2), /unknown market/);
});

async function connect(tools: OrbitTools) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(tools);
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}

test("the server lists every tool, read tools marked read-only", async () => {
  const client = await connect(new OrbitTools(network, deployment));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "advance",
    "cancel_order",
    "close_position",
    "get_account",
    "get_prices",
    "list_products",
    "place_order",
    "set_brackets",
    "verify_account",
    "verify_deployment",
  ]);
  for (const t of tools) {
    const read = ["get_account", "get_prices", "list_products", "verify_account", "verify_deployment"].includes(t.name);
    assert.equal(t.annotations?.readOnlyHint, read, t.name);
  }
  const place = tools.find((t) => t.name === "place_order")!;
  assert.deepEqual((place.inputSchema as { required?: string[] }).required?.sort(), ["account", "market", "notional", "side"]);
  await client.close();
});

test("without a key, trading tools refuse with a readable error", async () => {
  const client = await connect(new OrbitTools(network, deployment));
  const r = (await client.callTool({
    name: "place_order",
    arguments: { account: "1", market: "BTC", side: "long", notional: "100" },
  })) as { isError?: boolean; content: Array<{ text?: string }> };
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text!, /trading is off/);
  const bad = (await client.callTool({ name: "get_account", arguments: { account: "x" } })) as { isError?: boolean; content: Array<{ text?: string }> };
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text!, /whole number/);
  await client.close();
});
