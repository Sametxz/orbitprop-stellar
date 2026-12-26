// The MCP server: describes each OrdealProp tool and routes calls to tools.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { OrdealTools, describeError, parseId } from "./tools.js";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

/**
 * Run a tool; a failure comes back as a tool error the model can read, not a
 * protocol error. A result is given as text and as structured content (an
 * object; a list is wrapped as `{ items }`).
 */
async function run(f: () => Promise<unknown>) {
  try {
    const text = json(await f());
    const value = JSON.parse(text) as unknown;
    const structuredContent = (value !== null && typeof value === "object" && !Array.isArray(value) ? value : { items: value }) as Record<string, unknown>;
    return { content: [{ type: "text" as const, text }], structuredContent };
  } catch (e) {
    return { content: [{ type: "text" as const, text: describeError(e) }], isError: true };
  }
}

const account = z.union([z.string(), z.number()]).describe("Venue account number, e.g. \"2\"");
const amount = z.union([z.string(), z.number()]);
const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
/** Writes that cannot be undone: closing a position, replacing brackets, cancelling an order. */
const IRREVERSIBLE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

export const INSTRUCTIONS = `OrdealProp runs prop-trading challenges on Stellar (testnet). An account trades
simulated positions priced by an on-chain oracle; its rules (profit targets,
daily loss and trailing drawdown floors, fees) are enforced by contracts with
no admin. Prices are in the oracle's units (shown as decimals); notionals and
balances in tokens. Orders fill at the first tick from their active_from time
on, once its price is final. Reflector-priced products have a tick every
300 s, whose price is the average of the trades in the 300 s after it and is
final 360 s after it: a market order's fill is known 6 to 11 minutes after it
was placed, and only then can its position be closed, so set a stop loss with
the order. Breaking a floor halts the account and fails the challenge. An
account whose trader does nothing until expires_at ends, too. Trading tools act
as the account's delegate: they can place and cancel orders but never move
funds. Accounts that OrdealProp did not open are refused.

How orders fill: a market order or close at the next tick's price. A limit entry
and a take profit at exactly their own price, once a tick's price is there or
better: never better than that, so one on the wrong side of the market gives
money away and is refused here. A stop entry and a stop loss wait until a tick's
price reaches them and fill at the price of the tick after it, which can be
worse. An entry is cancelled if the free margin does not cover it when its turn
comes; a waiting limit keeps its margin from limits placed after it.`;

export function createServer(tools: OrdealTools): McpServer {
  const server = new McpServer({ name: "ordealprop", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "list_products",
    {
      title: "List challenge products",
      description: "Every challenge product: fee, account size, profit targets, loss floors, markets and leverage, price source.",
      annotations: READ,
    },
    () => run(() => tools.listProducts()),
  );

  server.registerTool(
    "my_accounts",
    {
      title: "List the accounts this server may trade",
      description: "The accounts whose owners gave this server's key access, and for how many more days. Start here when no account number was given. Every phase of a challenge has a new account, which needs access of its own.",
      annotations: READ,
    },
    () => run(() => tools.myAccounts()),
  );

  server.registerTool(
    "get_account",
    {
      title: "Get an account",
      description:
        "An account as of now: status, equity, balance, halt floor, open positions, pending orders, when it expires if nobody trades it, freshness, whether this server may trade it, and its challenge. Every phase has its own account: if challenge.counts is false, the challenge is over or has moved to challenge.current_account, which needs its own delegate.",
      inputSchema: { account },
      annotations: READ,
    },
    (a) => run(() => tools.getAccount(parseId(a.account, "account"))),
  );

  server.registerTool(
    "get_prices",
    {
      title: "Get prices",
      description: "The latest final oracle price of each market the account trades.",
      inputSchema: { account },
      annotations: READ,
    },
    (a) => run(() => tools.getPrices(parseId(a.account, "account"))),
  );

  server.registerTool(
    "verify_account",
    {
      title: "Verify an account",
      description:
        "Work the account out again from public events and oracle prices: every request, order and fill, its balance, margin and loss limits at every tick, so whether it ended when it should and not before. Independent of the app and the keeper. Events older than a week, which public RPCs no longer have, come from deployments/<network>-events.json; each is compared with the hash the ledger keeps of it.",
      inputSchema: { account },
      annotations: READ,
    },
    (a) => run(() => tools.verifyAccount(parseId(a.account, "account"))),
  );

  server.registerTool(
    "verify_deployment",
    {
      title: "Verify the deployment",
      description: "Check each contract's on-chain WASM hash against the recorded one, and how the contracts point at each other.",
      annotations: READ,
    },
    () => run(() => tools.verifyDeployment()),
  );

  server.registerTool(
    "place_order",
    {
      title: "Place an order",
      description:
        "Open a position: a market order, or a limit or stop entry at a price (a limit on the better side of the last price, a stop past it). Optional stop_loss and take_profit set brackets on it. Needs this server's key to be the account's delegate.",
      inputSchema: {
        account,
        market: z.union([z.string(), z.number()]).describe('Market symbol such as "BTC", or its index'),
        side: z.enum(["long", "short"]),
        notional: amount.describe("Position size in tokens, e.g. \"500\""),
        type: z.enum(["market", "limit", "stop"]).optional().describe("Default market"),
        price: amount.optional().describe("Limit or stop price"),
        stop_loss: amount.optional(),
        take_profit: amount.optional(),
      },
      annotations: WRITE,
    },
    (a) =>
      run(() =>
        tools.placeOrder({
          account: parseId(a.account, "account"),
          market: a.market,
          side: a.side,
          notional: a.notional,
          type: a.type,
          price: a.price,
          stop_loss: a.stop_loss,
          take_profit: a.take_profit,
        }),
      ),
  );

  server.registerTool(
    "set_brackets",
    {
      title: "Set stop loss / take profit",
      description:
        "Set or replace the stop loss and take profit of an open position (or of a pending entry, by its order id). Leaving one out removes it. A stop loss closes the position at the price after the one that reaches it.",
      inputSchema: { account, position: z.number().int().positive(), stop_loss: amount.optional(), take_profit: amount.optional() },
      annotations: IRREVERSIBLE,
    },
    (a) =>
      run(() =>
        tools.setBrackets({ account: parseId(a.account, "account"), position: a.position, stop_loss: a.stop_loss, take_profit: a.take_profit }),
      ),
  );

  server.registerTool(
    "close_position",
    {
      title: "Close a position",
      description: "Close an open position at the next final tick's price.",
      inputSchema: { account, position: z.number().int().positive() },
      annotations: IRREVERSIBLE,
    },
    (a) => run(() => tools.closePosition({ account: parseId(a.account, "account"), position: a.position })),
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel an order",
      description: "Cancel a pending order (an entry cancels its brackets too).",
      inputSchema: { account, order: z.number().int().positive() },
      annotations: { ...IRREVERSIBLE, idempotentHint: true },
    },
    (a) => run(() => tools.cancelOrder({ account: parseId(a.account, "account"), order: a.order })),
  );

  server.registerTool(
    "advance",
    {
      title: "Advance an account",
      description:
        "Write the account's final ticks on chain (fills, and its end). Anyone may; the outcome is the same whoever does it and when. Useful when no keeper runs.",
      inputSchema: { account },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) => run(() => tools.advance(parseId(a.account, "account"))),
  );

  return server;
}
