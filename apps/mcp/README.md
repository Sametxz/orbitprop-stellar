# @orbitprop/mcp

An MCP server (stdio) that lets an AI agent read OrbitProp and trade one
challenge account as its delegate.

| Tool | What it does | Needs a key |
|---|---|---|
| `list_products` | Products: fee, size, targets, loss floors, markets, price source | no |
| `get_account` | Status, the challenge it belongs to and whether it still counts for it (each phase has its own account), equity, balance, halt floor, positions, orders, freshness, delegate | no |
| `get_prices` | Latest final oracle price of each market | no |
| `verify_account` | Replays the account's fills against the oracle and the fill rules | no |
| `verify_deployment` | Contract WASM hashes and how the contracts point at each other | no |
| `place_order` | Market, limit or stop entry, optional stop loss / take profit | delegate |
| `set_brackets`, `close_position`, `cancel_order` | Manage positions and orders | delegate |
| `advance` | Archive the price feed if needed, then write final ticks on chain | any key (pays the fee) |

## Safety

- Trading tools act only on accounts whose live delegate is the server's
  key (`ORBIT_AGENT_SECRET`). The owner gives it access on the account's
  page in the web app ("Let an AI agent trade this account") or with
  `set_delegate`, for at most 30 days, and can revoke it at any time. An
  account has one such key: turning on one-click trading replaces it.
- A delegate can place, change and cancel orders. It cannot claim payouts,
  withdraw or move funds; the venue enforces this, not the server.
- An agent can lose the challenge it trades. `ORBIT_AGENT_MAX_NOTIONAL` caps
  the size of one order; this server enforces it, not the contract.
- Use a key made for the agent, never the owner's key.

## Run

```sh
pnpm --filter @orbitprop/mcp build
ORBIT_NETWORK=testnet ORBIT_AGENT_SECRET=S... node apps/mcp/dist/src/main.js
```

With Claude Code, from the repository root:

```sh
claude mcp add orbitprop --env ORBIT_NETWORK=testnet --env ORBIT_AGENT_SECRET=S... -- node apps/mcp/dist/src/main.js
```

Without `ORBIT_AGENT_SECRET` only the read tools work.

## Demo agent

A scripted client that drives the server the way a model would: lists
products, reads its account and prices, places a small BTC market order
with a stop loss and take profit 2 % away, waits until the fill is on
chain, and verifies the account.

```sh
ORBIT_NETWORK=testnet ORBIT_AGENT_SECRET=S... pnpm --filter @orbitprop/mcp demo:agent -- --account 7
```
