# What is built, part by part

The details behind the short table in the [README](../README.md#built). What
is not built is in the table under it.

## `crates/ordeal-core`

Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity,
fill fee, initial margin, risk floor (trailing lock, daily roll, breach test),
and the per-tick account engine (market, limit and stop entries, stop loss /
take profit brackets, tick cursor, halt on breach, end of an account nobody
uses).

Each tick runs market orders and stops that an earlier price reached, then
brackets (stop loss before take profit), then limit and stop entries. Market
orders fill at the tick price, limits and take profits at their own price,
never better, and a stop or stop loss at the price after the one that reached
it.

No order is picked by the price it gets: the margin an entry may use is
counted at the prices before its own, and a limit sets its margin aside
whether it is reached or not. Brackets can be set on a pending entry, replace
earlier brackets from the next tick, and go with their position. Rounding
always goes against the trader.

Values are bounded (start, notional, usable prices), so no tick can fail on
trader input or oracle data; the margin check covers the fill fee. A position
keeps the last price its market had, for equity, margin and the loss limits,
so a market without prices does not switch the limits off; after a day without
one it can be closed at that price.

An account whose trader has placed and cancelled nothing for a set time
expires: its positions close at their last prices and its orders are
cancelled. Intents made while an account is behind wait in a small queue and
apply at exactly the state the trader could see.

Property tests over random configs (resolutions crossing midnight, leverage
1–100, extreme prices and notionals, and limit, stop and bracket intents
placed near the market) check path independence (keeper timing and how far a
trader call advanced never change outcomes, including with an oracle that
publishes late), that advance never fails and stays in its event budget, that
the event history explains the balance, that every entry had its margin at the
prices before its own (at its own price the account may have less, see "Prices
and time" in [SECURITY.md](../SECURITY.md)), that every fill is at the price
its order kind allows, that a price goes to the same orders whatever it is
(`tests/blind_fills.rs`, where bots also try to earn from stops, stop losses
and margin on a market moving at random, and do not), idempotency, that
intents only affect future ticks, and that an account expires exactly when its
time since the last accepted intent is up; a coverage test checks the
generators reach daily and trailing halts, expiries, day rolls, queued
intents, limit and stop fills, stop losses, take profits and crossed brackets.

## `contracts/venue`

Trading core contract, no admin and no upgrade: `open_account`, `place`
(market, limit and stop entries, closes, stop loss / take profit brackets),
`cancel`, permissionless `advance` (bounded per call) and `advance_many` (up
to 8 accounts sharing one call's tick and event budget, for keepers), `view`,
and `summary` (the view in a few numbers, for programs).

Each manager's accounts are numbered in a row of their own, so nobody else's
move the number of its next one. `set_delegate` lets the owner give a key the
right to place and cancel orders on one account until a ledger (at most ~30
days), for one-click trading or agents; a delegate can never move money;
`revoke_delegate` ends it.

Every function that takes a signature asks for it only after its last call to
a price source, so a hostile one cannot use it (a test has one try). A trader
call on an account too far behind for one call, or ahead of the oracle's
published prices, queues its intent (`intent_queued`) instead of failing; a
later advance applies it with the same result.

The queue holds 4 intents; a fifth call fails (`QueueFull`) and changes
nothing. Ticks are processed only once final (`tick + finality_lag <= now`,
lag set per account at opening) and published by the oracle (never past its
SEP-40 `last_timestamp`), so neither an early call nor a late feed can skip a
price: a late tick only delays processing, and a trader call meanwhile queues.

An account expires after the time without an order its manager set (0 for
never). Every request it takes leaves an event (`order_placed`,
`cancel_accepted`, `intent_queued`), so an account can be worked out again
from its events and the prices alone. Integration tests run against the real
demo oracle.

Tests with the release WASM measure the heaviest calls: one full advance (five
positions with brackets, 128 ticks) takes about 51M CPU instructions, 62M over
four markets, and a full `advance_many` (eight such accounts, 16 ticks each)
about 59M, of the 400M the network allows a transaction. CI fails if one of
them needs half of any limit: instructions, memory, entries read and written,
bytes written, events.

## `contracts/reflector-adapter`

SEP-40 view of a Reflector feed served only from its own append-only archive,
so prices outlive the feed's ~1 day of history and every reader sees the same
prices. Reflector's price for a time is the average of the trades in the five
minutes before it; the adapter serves it under the time they begin, so that an
order, which fills at a tick after it was placed, never gets a price whose
trades could already be seen.

It archives a fixed list of assets (set at deploy, at most 8). `record` is
permissionless: it appends the next ticks (at most 32 per call) in order, only
those the feed has published (its `last_timestamp`); a tick the feed never had
is a gap, the same for everyone, and a price that is missing while the others
are there becomes one only once the feed has gone on to the next tick.

A feed that fails, or no longer has the base, resolution and decimals it began
with, makes no gaps: the archive waits for it, at most two days per tick, so
that a feed that is gone for good keeps nobody in a position. Its own
`last_timestamp` is the archive head, so the venue never processes a tick that
has not been archived.

Tests:

- reads come only from the archive
- a late tick waits instead of becoming a gap
- the venue reaches the same account state whether the feed publishes on time,
  late, or forgets its history after archiving (removing the venue's cap makes
  that test fail)
- a tick archived only after the feed dropped it is a gap for every account,
  whenever each was advanced
- past trades do not tell the price an order will get
- a feed that fails for a while or for good.

Trust window: each tick must be archived within the feed's ~1 day of history,
or it becomes that gap (see [SECURITY.md](../SECURITY.md)). Release-WASM
tests: one `record` of 32 ticks for 4 assets takes about 29M CPU instructions,
a full 128-tick advance through the adapter about 61M; they too must stay
under half of every limit. On testnet it wraps Reflector's CEX/DEX feed and
prices the 10K to 100K plans.

## `contracts/demo-oracle`

Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`,
`price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The
admin loads the series in chunks into a running hash chain; `seal()` removes
the admin for good.

## `contracts/prop-challenge`

First program, v1. Products are data (markets, risk limits, phase targets,
payout terms, fee). The admin adds them and switches their sale on or off;
nothing else about one can ever change. `join` takes the fee and reserves the
product's payout cap in the vault (sales stop when it cannot), then opens a
venue account.

Phase 1, phase 2 and the funded stage each run on an account of their own,
opened at the start balance with the same limits: the trader moves on with
`progress` once flat and at target, and the account left behind no longer
counts (tests cover a profit and a halt on a passed account, a halt in phase
2, accounts opened by others, and delegates, whose access stays with the old
account).

A halted account fails the challenge, and one its trader left unused for the
product's time (30 days; Sprint 7) ends it; both free the reserve (`release`,
callable by anyone; trader calls record it too). A payout that is due when an
account expires stays the trader's.

`claim` pays the split of funded profit above a buffer, once the trailing
floor has locked, at most once per claim gap, up to what is left of the
challenge's lifetime cap (reserved once at join, never topped up); profit
already paid for is counted, so it is never paid twice.

The demo oracle's series is public, so Sprint is a demo: its lifetime cap (8
USDC) is below its fee (10 USDC), and the deploy script refuses a demo-oracle
product where it is not; the plans on Reflector prices are the real test.
`evaluate` returns the stage, generic metrics and the calls available now.
`fund_vault`, `withdraw_free` (admin, free funds only),
`challenges_of(trader)`.

Fee token: fixed per deployment, test USDC on testnet. Tests cover the full
path from join to payout, caps, claim gaps, failures and expiries against the
real venue and demo oracle.

Attack tests call every function without the right signature, and play random
games in which traders who know the prices to come, strangers and the admin do
whatever the contracts let them: the books are checked after every move, every
account must end like a twin that only its trader touched, and at the end
nothing may be locked up.

## `contracts/mock-program`

Test-only second program (a trading competition; never deployed). Its tests
open accounts from it and from prop-challenge on one venue and oracle: the
same orders give the same state, and neither program can score, list or
release the other's accounts. Its `score` is the realised balance and leaves
open positions out, so a real competition would have to ask for a flat account
first, as prop-challenge does.

## `packages/contracts`

Typed TypeScript clients generated from the contract WASM (`pnpm
gen:clients`); CI fails if they are out of date. Only the SDK imports them.

## `packages/sdk`

`@ordealprop/sdk`: networks and deployments, keypair signers, `Venue` (reads,
market, limit and stop orders, `setBrackets`, cancel, `setDelegate` /
`revokeDelegate`, `advance` pinned to an already final tick), `PropChallenge`
(products, `join`, `evaluate`, `progress`, `claim`, `release`), a SEP-40
`Oracle` reader, PnL and floor helpers with the core's rounding, a guest key
kept in the browser on test networks only, a browser session key for one-click
trading, a check that a wallet signed as the right address for the right
network, a purchase in USDC bought with XLM on the built-in exchange, trade
history, price history and challenge totals from the chain, a typed event
reader, exact token units.

Contract errors are reported by variant name; a sent transaction with an
unknown outcome is reported with its hash (`TxPendingError`) instead of being
resent; refusals say why, and busy-RPC or stale-sequence refusals are retried;
a purchase or stage change leaves room for up to 4 accounts that others open
between its simulation and its ledger (checked on the local network for a
purchase with one other buyer in between); a trader's write leaves room to
settle the prices that become final in that time (21 writes on 10-second
prices on testnet: none failed for it or was sent twice); local keys are
re-funded after a network reset; nothing is signed that covers more than the
one call (and, for a purchase, the fee the buyer was shown), or that may cost
more than 20 XLM in network fees (400 on testnet, where XLM is free and
storing something gets dear at once when the network is full).

Unit tests offline; an end-to-end run on the local network joins, trades,
delegates a session key that sets brackets and places and cancels a limit
order, closes (the brackets go with the position) and reads the events back.

## `apps/keeper`

Keeper, running on Fly.io for testnet (container image
`apps/keeper/Dockerfile`): every pass begins with the price archive: it
extends it to the feed's latest published tick (32 ticks per call, up to 10
calls, so it catches up after downtime while the feed still holds them) and
logs an alert for every gap and when the archive trails the clock by more than
an hour. Then it follows the venue's events.

After a start it reads the stored challenges of our programs and their
accounts once, 200 entries a request and some requests a pass (no dependence
on how long events are kept); a test run against testnet compared all 48
accounts with the contracts' own answers and found no difference. Accounts
that our programs did not open are not followed, so strangers cannot hold it
up.

It advances an account when a market order's first tick is final (always
first, the longest wait first) and sweeps accounts with open positions or
conditional orders, more rarely when their trader has been away, a capped
number and at most a minute per pass.

Due accounts with the same oracle and finality lag go in one `advance_many`
call (one by one if a batch fails); accounts a challenge has passed are
skipped; challenges of a program that was replaced are served until they end.

It warns when its own key runs low on XLM and, on a test network, gets 10,000
more from the friendbot below 5,000; it warns when the vault can pay the
rewards of fewer than 40 more of the largest plan and, on a test network, adds
20,000 USDC bought with friendbot XLM; and it warns when the newest price of a
market is more than 2 % away from Chainlink's on Stellar.

When a challenge's account halts, or the time of one nobody uses is up, it
calls the program's `release` (simulated first, so nothing is sent unless the
challenge would end now; at most 20 a pass), which records the end and returns
the reserve to the vault (an end-to-end run on the local network shows it for
a halt, with a local-only product whose first fill halts the account; expiry,
which takes at least a day, is covered by unit and contract tests only);
failing accounts back off.

It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or
`--once`). An end-to-end run shows the keeper filling an order the trader
never advanced.

## `apps/web`

Next.js app, hosted on Vercel for testnet and run locally against the local
network. The landing page, `/plans`, `/rules` and `/how-it-works` read plans,
terms and prices from the contract when they are opened.

Wallets: a guest key made in the browser (test networks only), Varial
(formerly Freighter), xBull, Albedo, Hana and Rabet through the adapters of
Stellar Wallets Kit; every signature is checked to be by the connected address
for this network. `/checkout` pays the fee in USDC, or first swaps XLM to
exactly the fee on Stellar's built-in exchange.

`/dashboard` lists the wallet's challenges, and says how many more it has on
contracts that were replaced; `/account/<id>` is the trading terminal.

On a computer it is one screen:

- a top bar with the account's figures (equity, balance, open profit, today's
  result, margin) and a bar for each rule: how much of the max loss and of the
  daily limit is used, and how far the balance has come to the target
- the chart
- a dock with the markets, the equity between where the challenge ends and
  where it passes, the order form and the coming prices
- positions, orders, trades, a log and the equity curve below
- a status bar (the network and how fast it answers, how old the last price
  is, keyboard shortcuts).

A phone shows one part at a time (chart, trade, positions, account).

The candlestick chart (drawn with TradingView's open-source Lightweight
Charts) in four candle lengths is built only from the oracle prices that
orders are checked against, with the high and low of what is on screen,
averages, bands and RSI, the account's fills, entries and waiting orders, the
prices at which the daily limit and the max loss would be hit, a horizontal
line, a trend line and a measure, price alerts kept in the browser, stop loss,
take profit and entry lines that can be dragged, and a full screen.

Market, limit and stop orders with stop loss and take profit, and before one
is sent its margin and the margin in use after it, fee, result at both exits
in USD and in percent of the start, how many such losses fit before a limit,
and the price at which each loss limit would be hit; for every position the
same two prices, the price at which closing every position reaches the target,
and its profit in percent of the position and of the account;
a close for one position or all; a waiting limit or stop can be changed (it is
cancelled and put back into the form, and the page says until which price a
cancelled order can still fill); one-click trading, an agent's access, and the
calls the program offers (next stage, claim).

Every request shows at once where it stands (being submitted, waiting for
which price and how long, filled at what price or refused and why), and fills
count in the positions and the history as soon as their price is final, marked
while no transaction has written them yet. When the keeper is late it says so,
and a page with a key that signs without prompts writes the prices itself.

`/status` works out from the chain whether prices, accounts, keeper and vault
are on time, and how full the test network's storage is; every page says so
when something is late, and then offers a visitor to write the missing prices
and accounts with a key made for that.

`/trader/<address>` and `/certificate/<id>` are public records and
`/transparency` is a live dashboard read from the contracts and their events
(the kept file, then the RPC) and read again every 30 seconds while open (the
reader can pause it), with every figure on real prices kept apart from those
on Sprint's made-up ones:

- the latest 25 sales, phases passed, failures, payouts and vault transfers
  and the latest 15 fills, each with its transaction
- fees and sales by plan with each plan's fee and most it can pay
- how far the challenges sold got and the pass rates
- fill volume, open positions and traders' results by market
- funded challenges
- every payout, with the median time from funded to first reward
- the reserve with what the contract holds by the token's own ledger entry,
  how many times that covers what is set aside and where it came from
- the sums of its events held against the contract's own totals for fees,
  rewards and what is set aside, and against that ledger entry
- the addresses of every contract, the keeper and the programs that were
  replaced.

Each chart has its numbers in a table under it, and on a phone the tables
become cards. The plans and the rules say how long an account may go unused,
and the dashboard says so again in the last quarter of that time. Every
address has a content security policy: no script from elsewhere runs, and a
page talks only to the network's own servers.

The terminal was run in a browser on testnet with a guest key on 18 Dec 2026
(`test/e2e/journey.ts`): swap, purchase, the layout on a computer and a phone,
the chart's candle lengths and a dragged stop loss, a market order (in two
runs filled 14.0 s after the click both times, closed 16.7 and 17.3 s after),
the trade history and the equity curve, agent access, the replay on `/verify`,
a waiting order that was cancelled, two positions closed with one button, both
phases and the funded stage each on its new account, a claimed reward and the
certificate.

The wallet journey (`test/e2e/wallet-journey.ts`) ran there the same day with
Varial and Albedo played where the real ones answer: a refused and then
accepted connection, another network and a lock, two signatures for an order
with exits, one-click trading on and off, an order signed in Albedo's window
and one whose window was closed.

On a 10K account the terminal showed a fill at Reflector's price 3.0 s after
the price was final. The same journeys on the local network last ran with the
trading page before this one. The extension wallets are not yet tried with
their extensions installed.

## `apps/mcp`

MCP server (stdio) for AI agents, built on the SDK only: read tools
(`list_products`, `my_accounts`, `get_account`, `get_prices`,
`verify_account`, `verify_deployment`) and trading tools (`place_order` with
optional brackets, `set_brackets`, `close_position`, `cancel_order`) that act
only on accounts whose live delegate is the server's key, so an agent can
never claim, withdraw or move funds; `advance` archives the price feed if
needed, then writes final ticks.

Every tool refuses an account that OrdealProp's programs did not open before
reading anything of it, so a stranger's texts never reach the model.
`get_account` also says at what equity the challenge ends and when, if nobody
trades it. An order or exit whose price is on the wrong side of the market,
which the venue would fill at once or at that bad price, is refused before it
is sent. Optional per-order notional cap.

`demo:agent` is a scripted MCP client that reads, places a bracketed BTC
market order, waits for the fill on chain and verifies the account. Unit tests
over an in-memory transport, among them the refusal of a stranger's account by
every tool; a local end-to-end run checks that a non-delegate key is refused
and that the agent's fill verifies clean.

Checked on testnet: a fresh owner bought a 10K plan and delegated to a fresh
agent key; the demo agent's BTC order filled on chain at Reflector's archived
price and verified clean. Setup in
[apps/mcp/README.md](../apps/mcp/README.md).

## Verify page

`/verify` in the web app, backed by `verifyContracts`, `verifyLinks` and
`verifyAccount` in the SDK, reads only public servers of the network from the
browser:

- the SHA-256 of the WASM each contract runs against the hash recorded at
  deploy (a contract without a recorded hash fails), and the functions each
  exports
- how the contracts point at each other on chain (the program's venue and
  token, each product's oracle, the adapter's feed, whether the demo oracle is
  sealed)
- the newest price of each market next to the one Chainlink had on Stellar at
  the same time (`secondOpinion`
- testnet has no Chainlink feed of SOL)
- and, for an account, the whole of it worked out again from its trader's
  requests, which the venue writes down with their ledger times, and the
  oracle's prices.

Each request had to be taken or refused, and for that reason, first in, first
out. Each order had to fill, wait or be cancelled at that tick, in that turn
and at that price: market orders and closes at the first price that counts for
them, stops and stop losses at the one after the price that reached them,
which an event names, limits and take profits at their own price once the tick
reaches it.

Each entry had to have its margin, fees and profits are exact, and the account
had to end at the first loss limit it broke or when its time was up, not
earlier and not later. What the venue stores has to be what that leaves. Each
market's prices are read once per check. Public RPCs forget events after a
week, so `pnpm keep:events` writes them to `deployments/testnet-events.json`
before that.

Nobody has to trust that file: the ledger keeps the SHA-256 of what every
contract call returned and emitted, and each transaction read from the file is
compared with it, read from Horizon. On 17 Dec 2026 all 27 accounts there were
then replayed against an RPC made to forget the first hours: the same result
for each, and all 254 transactions from the file matched.

Checks it cannot make (missing events or prices) are listed as not verified,
apart from broken rules.

Its rules are a second version of the engine's, so the tests run it on 80
random accounts that the engine itself played
(`crates/ordeal-core/examples/accounts.rs`) and on the same accounts tampered
with: each event left out, each figure the venue writes or stores off by one,
orders backdated, requests answered out of turn or against the rules, stops
filled at the price that reached them.

Unit tests cover the rules, including fills that break them; the local
end-to-end run asserts a clean result for a traded account. The page states
what it still trusts (the deployment file, its own code, the RPC). Checked on
testnet: a 10K account's BTC market order filled at Reflector's archived price
for its tick, written on chain by the hosted keeper, and verifies clean.

## Testnet deployment

`pnpm deploy:testnet` deploys the contracts (with reflector-adapter where
`config/networks.json` names a Reflector feed), adds the products, funds the
payout vault from several friendbot keys and runs a smoke trade; addresses and
WASM hashes are in `deployments/testnet.json`. The demo oracle on testnet
plays a synthetic series. The full loop, every kind of order and the cheat
attempts above ran against it.

## CI

GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a
128 KiB size gate, and the heaviest calls of the release WASM against the
network's limits; TypeScript typecheck and tests; generated clients checked
against the WASM, and the verifier's random accounts against the engine; then
two deployments to a local network, the second in place of the first as on
testnet, the end-to-end runs of the SDK, MCP server, keeper and web app (in
Chrome) on the second, and the retirement of the first.

Actions are pinned to commits and downloaded tools to their checksums.
