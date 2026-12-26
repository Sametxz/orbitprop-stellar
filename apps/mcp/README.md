# @ordealprop/mcp

An MCP server (stdio) that lets an AI agent read OrdealProp and trade one
challenge account as its delegate.

| Tool | What it does | Needs a key |
|---|---|---|
| `list_products` | Products: fee, size, targets, loss floors, markets, price source | no |
| `my_accounts` | The accounts this server's key may trade, and for how long | delegate |
| `get_account` | Status, the challenge it belongs to and whether it still counts for it (each phase has its own account), equity, balance, halt floor, positions, orders, freshness, delegate, and when the account ends if nobody trades it | no |
| `get_prices` | Latest final oracle price of each market | no |
| `verify_account` | Works the account out again from its requests and the oracle's prices, by the rules: orders, fills, balance, margin, loss limits | no |
| `verify_deployment` | Contract WASM hashes and how the contracts point at each other | no |
| `place_order` | Market, limit or stop entry, optional stop loss / take profit | delegate |
| `set_brackets`, `close_position`, `cancel_order` | Manage positions and orders | delegate |
| `advance` | Archive the price feed if needed, then write final ticks on chain | any key (pays the fee) |

## Safety

- Trading tools act only on accounts whose live delegate is the server's
  key. The owner gives it access on the account's
  page in the web app ("Let an AI agent trade this account") or with
  `set_delegate`, for at most 30 days, and can revoke it at any time. An
  account has one such key: turning on one-click trading replaces it.
- Anyone can open accounts on the venue, with prices of their own, and name
  any key their delegate. Every tool refuses an account that OrdealProp's
  programs did not open, before anything of it is read: the model never sees
  what a stranger wrote.
- Anyone can also buy a challenge of their own and make the agent's key
  (public once it is a delegate) its delegate, to have the agent trade it and
  pay its fees. `ORDEAL_AGENT_OWNER` names the only owner whose accounts the
  server lists and trades; without it, `my_accounts` shows each account's
  owner.
- A delegate can place, change and cancel orders. It cannot claim payouts,
  withdraw or move funds; the venue enforces this, not the server.
- Orders the agent left stay in force after its access is revoked, until the
  owner cancels them.
- A limit, stop, stop loss or take profit on the wrong side of the last price
  is refused before it is sent. The venue would take it, and a limit through
  the market fills at its own bad price. The market can still move between the
  check and the fill.
- An agent can lose the challenge it trades. `ORDEAL_AGENT_MAX_NOTIONAL` caps
  the size of one order; this server enforces it, not the contract. With
  a key, it does not start if this limit or the owner is set under a name that
  only begins otherwise, which would be no limit.
- Use a key made for the agent, never the owner's key.
- Keep that key in a file and name the file, as below: typed on a command
  line it would stay in the shell's history and in the client's settings.

## Run

You need Node 22 and pnpm. From a fresh clone of the repository:

```sh
pnpm i
pnpm --filter "@ordealprop/mcp..." build     # with the three dots: the SDK it needs is built first
claude mcp add ordealprop --env ORDEAL_NETWORK=testnet -- node "$PWD/apps/mcp/dist/src/main.js"
```

That is enough to read: ask "Which OrdealProp plans are there?" or "Verify
OrdealProp account 11". Another MCP client takes the same command and
arguments. The server starts from any folder and needs no port.

To let it trade:

1. Buy a challenge on the web site with a guest key; the test money is free.
2. On the account's page choose "Let an AI agent trade this account", then
   "Make a new key for it" and "Give it access". The page gives the key free
   test XLM for its fees.
3. Save the secret key it shows to a file, for example `.ordeal/agent.key` in
   the repository (git ignores `.ordeal/`), and add the server with it:

With `OWNER` set to the address that owns the account:

```sh
claude mcp remove ordealprop
claude mcp add ordealprop --env ORDEAL_NETWORK=testnet --env ORDEAL_AGENT_SECRET_FILE="$PWD/.ordeal/agent.key" --env ORDEAL_AGENT_MAX_NOTIONAL=1000 --env ORDEAL_AGENT_OWNER="$OWNER" -- node "$PWD/apps/mcp/dist/src/main.js"
```

`my_accounts` then lists the account. Every phase of a challenge runs on a new
account, so give the key access again after you move on.

If it does not start, run the `node …` command by itself: it says why in one
line. (Hosts that keep secrets in the environment can set
`ORDEAL_AGENT_SECRET` to the key itself.)

## Demo agent

A scripted client that drives the server the way a model would: lists
products, reads its account and prices, places a small BTC market order
with a stop loss and take profit 2 % away, waits until the fill is on
chain, and verifies the account.

```sh
ORDEAL_NETWORK=testnet ORDEAL_AGENT_SECRET_FILE="$PWD/.ordeal/agent.key" pnpm --filter @ordealprop/mcp demo:agent -- --account 7
```
