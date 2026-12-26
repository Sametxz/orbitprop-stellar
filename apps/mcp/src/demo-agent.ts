#!/usr/bin/env node
// A scripted agent that drives the OrdealProp MCP server the way a model
// would: it starts the server over stdio, reads the products and its
// account, places a small market order with a stop loss and take profit
// 2 % away, waits for the fill, and verifies the account from public data.
//
//   pnpm --filter @ordealprop/mcp demo:agent -- --account 2 [--market BTC] [--notional 100] [--wait-secs 900]
//
// Env as for the server: ORDEAL_NETWORK, and ORDEAL_AGENT_SECRET_FILE naming a
// file with the account's delegate key (the owner gives it access on the
// account's page).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DemoOptions {
  account: string;
  market: string;
  notional: string;
  waitSecs: number;
  /** Between checks; default 15 s. */
  pollMs?: number;
  env: Record<string, string>;
  log?: (line: string) => void;
}

export interface DemoResult {
  order: number;
  filled: boolean;
  verification: { result: string; problems: string[]; fills: number };
}

type Text = { content: Array<{ type: string; text?: string }>; isError?: boolean };

/** Run the demo session against a fresh server process. */
export async function runDemo(o: DemoOptions): Promise<DemoResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const server = fileURLToPath(new URL("./main.js", import.meta.url));
  const transport = new StdioClientTransport({ command: process.execPath, args: [server], env: o.env, stderr: "inherit" });
  const client = new Client({ name: "ordealprop-demo-agent", version: "0.1.0" });
  await client.connect(transport);
  const call = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    log(`→ ${name} ${JSON.stringify(args)}`);
    const r = (await client.callTool({ name, arguments: args })) as Text;
    const text = r.content.map((c) => c.text ?? "").join("");
    if (r.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as T;
  };
  try {
    const tools = await client.listTools();
    log(`server offers: ${tools.tools.map((t) => t.name).join(", ")}`);

    const products = await call<Array<{ name: string; markets: Array<{ symbol: string }> }>>("list_products");
    log(`  ${products.length} products: ${products.map((p) => p.name).join(", ")}`);

    type Account = {
      status: string;
      equity: string;
      positions: Array<{ position: number; market: string; entry: string }>;
      orders: Array<{ order: number }>;
      on_chain_positions: number[];
      this_server_can_trade: boolean;
      freshness: string;
    };
    const before = await call<Account>("get_account", { account: o.account });
    log(`  status ${before.status}, equity ${before.equity}, ${before.positions.length} positions, can trade: ${before.this_server_can_trade}`);
    if (!before.this_server_can_trade) throw new Error("this agent's key is not the account's delegate");
    if (before.status !== "active") throw new Error(`the account is ${before.status}`);

    const prices = await call<{ prices: Array<{ symbol: string; price: string | null }> }>("get_prices", { account: o.account });
    const p = prices.prices.find((x) => x.symbol.toUpperCase() === o.market.toUpperCase())?.price;
    if (!p) throw new Error(`no final price for ${o.market} yet`);
    const mark = Number(p);
    log(`  ${o.market} last final price ${p}`);

    // Brackets 2 % away, with enough decimals for low-priced markets.
    const fmt = (x: number) => x.toFixed(x >= 1_000 ? 2 : 6);
    const stopLoss = fmt(mark * 0.98);
    const takeProfit = fmt(mark * 1.02);
    const placed = await call<{ order: number; active_from: string; queued: boolean }>("place_order", {
      account: o.account,
      market: o.market,
      side: "long",
      notional: o.notional,
      stop_loss: stopLoss,
      take_profit: takeProfit,
    });
    log(`  order #${placed.order} active from ${placed.active_from}${placed.queued ? " (queued)" : ""}`);

    type Verification = {
      result: string;
      problems: string[];
      fills: number;
      fill_list: Array<{ order: number; position: number; closing: boolean; price: string; tick: string }>;
    };
    const known = new Set([...before.orders.map((x) => x.order), ...before.positions.map((x) => x.position)]);
    // A queued order has no id until an advance applies it: it is the id that
    // was not there before.
    let order = placed.queued ? 0 : placed.order;
    let filled = false;
    let gone = false;
    const deadline = Date.now() + o.waitSecs * 1000;
    while (Date.now() < deadline) {
      await sleep(o.pollMs ?? 15_000);
      // Filled once the fill is written on chain (by this agent's advance or a keeper).
      await call("advance", { account: o.account }).catch((e: Error) => log(`  advance: ${e.message}`));
      const now = await call<Account>("get_account", { account: o.account });
      if (order === 0) {
        // The entry gets the lowest new id; its brackets come after it.
        const fresh = [...now.orders.map((x) => x.order), ...now.positions.map((x) => x.position)].filter((id) => !known.has(id));
        if (fresh.length === 0) continue; // still queued
        order = Math.min(...fresh);
        log(`  the queued order is #${order}`);
      }
      if (now.on_chain_positions.includes(order)) {
        const pos = now.positions.find((x) => x.position === order);
        log(`  filled on chain: long ${pos?.market} at ${pos?.entry}; equity ${now.equity}`);
        filled = true;
        break;
      }
      if (!now.orders.some((x) => x.order === order) && !now.positions.some((x) => x.position === order)) {
        gone = true; // filled and already closed (a bracket, or a halt), or cancelled: the fills tell
        break;
      }
    }

    const v = await call<Verification>("verify_account", { account: o.account });
    if (gone && order !== 0) {
      const entry = v.fill_list.find((f) => f.order === order && !f.closing);
      if (entry) {
        const exit = v.fill_list.find((f) => f.closing && f.position === entry.position);
        log(`  filled at ${entry.price} (${entry.tick})${exit ? `, then closed at ${exit.price} (${exit.tick})` : ""}`);
        filled = true;
      } else {
        log(`  order #${order} left the book unfilled`);
      }
    }
    if (!filled && !gone) log(order === 0 ? "  the order was still queued when the wait ran out" : "  not filled before the wait ran out");
    log(`  verification: ${v.result} (${v.fills} fills)`);
    return { order, filled, verification: { result: v.result, problems: v.problems, fills: v.fills } };
  } finally {
    await client.close();
  }
}

async function main() {
  const { values } = parseArgs({
    // pnpm passes a literal "--" through; it is not an end-of-options marker here.
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      account: { type: "string" },
      market: { type: "string", default: "BTC" },
      notional: { type: "string", default: "100" },
      "wait-secs": { type: "string", default: "900" },
    },
  });
  if (!values.account) throw new Error("--account is required");
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const r = await runDemo({
    account: values.account,
    market: values.market!,
    notional: values.notional!,
    waitSecs: Number(values["wait-secs"]),
    env,
  });
  if (!r.filled || r.verification.problems.length > 0) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
