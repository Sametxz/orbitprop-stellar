# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: early development (hackathon). This README lists only what is built.
> Everything else is in the NOT BUILT table below.

**Try it on testnet:** https://orbitprop.vercel.app. Choose "Connect Guest key":
the browser makes a testnet key, the friendbot funds it, and nothing asks you
to sign. Two products: "sprint" is fast practice on the demo oracle's synthetic
series (10 s ticks; the series is public, so its payouts stay below its fee); "standard" trades BTC, ETH and XLM at real prices from
Reflector's public feed (5-minute ticks, so an order fills a few minutes
later). A keeper runs on Fly.io.

## How to run

Nothing to install for the hosted app above. To run it yourself you need
Node 22 and pnpm (`corepack enable`); no Docker, stellar-cli or keys: the
contracts are already on testnet.

```sh
pnpm i
pnpm demo                 # ~1.5 min: a fresh friendbot key buys a sprint challenge and trades a full loop on testnet
pnpm demo -- --standard   # adds the Reflector-priced product (5-minute ticks, about 10 more minutes)
pnpm showcase             # ~15 min: a sprint challenge from purchase to an on-chain payout
pnpm proofs               # ~2 min: cheat attempts put on chain (see below)
```

`pnpm showcase` takes a fresh key through phase 1, phase 2 and a funded
account to a claim. It trades with foresight: the demo oracle's series is
public by design, and the script recomputes it (after checking it against
the prices on chain). That is why sprint is practice: its payout cap (8 XLM)
is below its fee (10 XLM).

`pnpm demo` buys a challenge, opens a market order, sets a stop loss and
take profit, rests a limit order and cancels it, closes, and evaluates the
challenge. It prints a Stellar Expert link for every transaction. The
hosted keeper writes the fills; if it is late, the script advances the
account itself (anyone may).

```sh
pnpm build
pnpm --filter @orbitprop/web dev   # the web app on http://localhost:3100, against testnet
pnpm keeper                        # be a keeper: advances due accounts and extends the price archive
pnpm mcp                           # MCP server for AI agents (see apps/mcp/README.md)
```

These use `ORBIT_NETWORK` when it is set. Without it they use the local
network if `deployments/local.json` exists, and testnet otherwise. Keys
the scripts create stay in the gitignored `.orbit/` folder. Running the
contracts on a local network needs Docker; see Develop below.

`config/networks.json` lists two testnet RPCs: SDF's, then Ankr's. The web
server, keeper, MCP server and scripts use SDF's while it reports itself
healthy on the testnet passphrase, and Ankr's only when it does not. The
web server asks once a minute (a page keeps the RPC it loaded with), the
keeper after ten failed passes in a row, and the MCP server and scripts
when they start.

## Deployed on testnet

From `deployments/testnet.json`. The venue and the oracles are immutable
(no admin, no upgrade); the `/verify` page checks each contract's WASM
hash on chain against this file and against the build.

| Contract | Address | Role | WASM sha256 |
|---|---|---|---|
| `venue` | [`CCJ7XEYCAWNNKTOE37BGQNYXUDESMRNJSNALGE36GHTZNO4WVYJSCIL7`](https://stellar.expert/explorer/testnet/contract/CCJ7XEYCAWNNKTOE37BGQNYXUDESMRNJSNALGE36GHTZNO4WVYJSCIL7) | Trading core: accounts, orders, ticks | `5537aa2f9a96…` |
| `prop_challenge` | [`CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT`](https://stellar.expert/explorer/testnet/contract/CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT) | Challenge program and payout vault (XLM) | `f8b6abc13507…` |
| `reflector_adapter` | [`CC5XQDW4HO2TIQJFI7NKV4PGKZWACNASHQEC3SDLGTDWIPMJTOIIBACY`](https://stellar.expert/explorer/testnet/contract/CC5XQDW4HO2TIQJFI7NKV4PGKZWACNASHQEC3SDLGTDWIPMJTOIIBACY) | Archive of Reflector's feed for the standard product | `c3269e756476…` |
| `demo_oracle` | [`CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA`](https://stellar.expert/explorer/testnet/contract/CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA) | Sealed synthetic series for the sprint product | `419981b2b598…` |

`prop_challenge` was built by [CI run 49555639565](https://github.com/Sametxz/orbitprop-stellar/actions/runs/49555639565)
(commit 2e11bc2); `venue` and `demo_oracle` have the same hashes as that
run's build. The deployed `reflector_adapter` was built from the source
before commit 5829955 (a constructor check for an empty feed and checked
arithmetic in an event). So a build of the current source matches only
`venue`: commit 5121367 later replaced `unwrap()` calls in
`prop_challenge` and `demo_oracle` with error codes (no change in
behaviour), and the adapter differs as above.

One `pnpm demo` run (15 Dec 2026):
- join (fee 10 XLM, 8 XLM reserved for payouts): [`d371aa7fae…`](https://stellar.expert/explorer/testnet/tx/d371aa7fae529c6fd5169649a7087fd381910263df52ccf0bb53e98b4ee79179)
- market order: [`a6b924ec60…`](https://stellar.expert/explorer/testnet/tx/a6b924ec60ddde16c98642c9807785169298f319793441fdfe9d81a1b8233eb2), filled by the keeper at the next tick: [`64900a2527…`](https://stellar.expert/explorer/testnet/tx/64900a2527e86472a79763a1a0177f19fcbe6a8bff29df59fcc4a3af55ec31a6)
- stop loss and take profit: [`3ba5ec817f…`](https://stellar.expert/explorer/testnet/tx/3ba5ec817fef347c37f3f8a44dc6d57812eba7738f0bfcc7f9084b63ac540e86)
- limit order, then its cancel: [`eccdd1bf41…`](https://stellar.expert/explorer/testnet/tx/eccdd1bf415cbec231e85d156350cbff757eeae28726860993643a87083149fc), [`2a1510c168…`](https://stellar.expert/explorer/testnet/tx/2a1510c168b536ab367bb248b09571e196afd46c691505b9a779d9b8962d9426)
- close: [`fa4072c256…`](https://stellar.expert/explorer/testnet/tx/fa4072c256af6e42304bf277130a199aa3946855e94feb2b638102d9c91b39a5), filled by the keeper: [`e838f8a766…`](https://stellar.expert/explorer/testnet/tx/e838f8a76618477fae01ca61db95a4dac0e43ec9d3eb8656ebd8ab4ae47afd1a)

One `pnpm showcase` run (15 Dec 2026, 13 minutes), the first payout:
- join: [`2e14361c5c…`](https://stellar.expert/explorer/testnet/tx/2e14361c5c3ba1f16a87e577494d13fce138a97b9de8e89db27c64016da6a4b9); phase 1 trade [`74e76e6515…`](https://stellar.expert/explorer/testnet/tx/74e76e6515058e37b5a02478d4feb81be9f84717f77a37931dd78d8c76f890a2) and close [`0964200d54…`](https://stellar.expert/explorer/testnet/tx/0964200d54f9fae4febc6ac6875dcae359828a224627c58bb588f17f4845bf9b)
- progress to phase 2: [`8957e8ec80…`](https://stellar.expert/explorer/testnet/tx/8957e8ec80250e7aa5acf415aa4bbc482578fb46a1b31fd8303414ffde9daab5); to funded: [`c178ec7224…`](https://stellar.expert/explorer/testnet/tx/c178ec72244ef8fa83be87ca0b5b7676302d8e77a8a23fba6fa14abf6f0438f1)
- claim, 8 XLM paid from the vault: [`8e3833125a…`](https://stellar.expert/explorer/testnet/tx/8e3833125af16503382ca73d891627a0a3bfeeca244cf85c6c12563d54b13fa3)
- The SDK verifier finds both accounts (7 and 8) clean: 4 fills each, every one at its rule's price.

`pnpm proofs` (15 Dec 2026) tries what should not work, with fresh keys,
and puts each refusal on chain as a failed transaction; `/verify` lists them
and re-checks their status:
- an order placed at 15:45:33 could not use the 15:45:30 price; it filled at
  the next tick's price: [`f56312b646…`](https://stellar.expert/explorer/testnet/tx/f56312b6465b11ec0bf80e1c667c026192b0f7309b1a31f5b2bd52d9b7197da3)
- a stranger may advance the account ([`1913146ce8…`](https://stellar.expert/explorer/testnet/tx/1913146ce82839b02cd2bf379f07c55c248e7673d423eddc396a226a23e0b11d)) but not cancel
  its order: refused with `NotOwner`, [`707871b60a…`](https://stellar.expert/explorer/testnet/tx/707871b60a299cdef5f8d83e3820785325c674ad31a6d116ad91c35b64640a5a)
- an AI agent's delegate key places orders ([`fc5100e461…`](https://stellar.expert/explorer/testnet/tx/fc5100e461e02c2a89f806fb5ad9d842a2d7135ef233877f6ef47679eda3b328)) but cannot
  extend its own access: refused for want of the trader's signature, [`5b47d830bb…`](https://stellar.expert/explorer/testnet/tx/5b47d830bbf51eb1352ef1c72c6990a3a273742fe8338ed31167f6f1e51d0562)
- the program's admin cannot withdraw funds reserved for payouts: refused
  with `InsufficientFree`, [`5b865d0eb6…`](https://stellar.expert/explorer/testnet/tx/5b865d0eb694a78d50720bdb8f931ed7ef979f8219f3435ac227aa39301e5298)

The ledger records only that a refused call failed; the error code is in
each transaction's diagnostic events, and the script checks it there before
recording a proof.

Security model and known limits: [SECURITY.md](SECURITY.md).

## How it works

```mermaid
flowchart LR
  subgraph prices["Price sources"]
    RF["Reflector feed (SEP-40)"] -->|"copied by record (anyone may call it)"| AD["reflector_adapter: append-only archive"]
    DO["demo_oracle: sealed series"]
  end
  subgraph chain["On chain"]
    VE["venue: accounts, orders, ticks (no admin, no upgrade)"]
    PC["prop_challenge: products, phases, payout vault"]
    OP["another program, e.g. a competition"]
    XLM[("XLM (SAC)")]
  end
  AD -->|"prices"| VE
  DO -->|"prices"| VE
  PC -->|"open_account as manager"| VE
  OP -.->|"open_account as manager"| VE
  PC -->|"fees in, payouts out"| XLM
  subgraph clients["Clients (packages/sdk)"]
    WEB["web app"]
    KP["keeper"]
    AI["MCP server for an AI agent"]
  end
  WEB -->|"join, progress, claim"| PC
  WEB -->|"place, cancel"| VE
  AI -->|"place, cancel: delegate key only"| VE
  KP -->|"advance: anyone"| VE
  KP -->|"record"| AD
```

- **The venue** runs every account by the same fixed rules: orders, fills at
  the oracle's tick price, margin, daily and trailing loss limits, halts. It
  has no admin and no upgrade function, and it never calls a program.
- **Programs** sell what runs on the venue. `prop_challenge` opens an account
  per phase as its manager, checks targets, keeps the payout vault and pays
  claims. A second program (tested in `contracts/mock-program`) runs on the
  same venue and cannot touch the first one's accounts.
- **Prices** come from a SEP-40 oracle, fixed per product when it is sold:
  Reflector's public feed through an archive that keeps every price once
  written, or the sealed demo series.
- **Time** advances in ticks. Anyone may call `advance`; the keeper does it
  when orders are due. An account's state depends only on its owner's
  orders (with the ledger time each was placed) and the oracle's prices,
  never on who advanced it or when. A property test checks this
  (`path_independence` in `crates/orbit-core/tests/engine_props.rs`), as do
  venue tests with keepers at different times.

## Who it is for

**Traders who buy evaluation challenges.** A trader pays a fee, trades a
simulated account under loss limits and, after passing, is paid a share of
the profit. Business Insider puts the industry at around $12 billion (an
estimate by the analytics firm ZipDo, [Dec 2025](https://finance.yahoo.com/news/inside-12-billion-prop-trading-183001184.html)).
What these traders cannot check today is whether the firm will pay:

- Payouts are rare. Data from FPFX Tech on 100,000 traders (300,000
  accounts) at 10 firms: 14% of the traders passed, 7% ever received a
  payout, typically about 4% of the account size
  ([Finance Magnates, Sep 2024](https://www.financemagnates.com/forex/exclusive-only-7-of-300000-prop-trading-accounts-achieved-payouts/)).
- Firms change the rules after the sale, as FundingTicks did in Dec 2025
  ([Finance Magnates](https://financemagnates.com/forex/prop-firm-fundingticks-faces-massive-backlash-after-retroactive-rule-change/)),
  or stop paying: The Funded Trader suspended payouts for an "internal
  audit" in Mar 2024 ([Finance Magnates](https://www.financemagnates.com/forex/prop-trading-firm-the-funded-trader-cites-internal-audit-to-suspend-payouts/)).
- Firms disappear: 80 to 100 may have closed in 2024
  ([Finance Magnates](https://www.financemagnates.com/forex/exclusive-80-100-prop-firms-wiped-out-in-2024s-industry-collapse/)).
- Payouts already move on public chains: the ten largest firms' wallets
  sent $115 million in crypto in Q1 2026, mostly payouts (on-chain data
  cannot tell them apart from payments to affiliates and vendors)
  ([Finance Magnates](https://www.financemagnates.com/forex/analysis/prop-firm-crypto-payouts-doubled-to-115-million-in-q1-2026-but-growth-has-stalled-since-december/)).

**What OrbitProp changes.** A product cannot be changed once sold. The price
feed is named in the product and archived. Each challenge's payout cap is
reserved in the vault when it is bought, the admin cannot withdraw it, and
the trader claims without anyone's approval. Every fill can be replayed by
anyone (`/verify`). OrbitProp does not make challenges easier to pass; it
makes the odds and the payout checkable before and after paying.

**For firms and communities (planned, not built).** The venue is shared
infrastructure: a prop firm, an exchange's trading competition or a trading
course can deploy its own program on it and inherit the engine, the price
archive, the keeper and the verifier. Revenue could come from challenge
fees net of payouts, or from a fee per account opened by other programs;
neither is implemented.

**Why Stellar.** Ledgers close about every 5 seconds, and processing ticks
on chain is cheap: in the `pnpm demo` run above, the keeper's advance that
filled the market order cost 0.0006 XLM in fees (placing the order cost 0.2
XLM and joining 1.8 XLM, mostly rent for the new storage entries).
Reflector publishes SEP-40 prices on chain; payouts are SAC transfers that
could be USDC instead of XLM; friendbot lets a new user start without a
wallet.

**Regulation.** Everything here runs on testnet with test XLM. How paid
challenges are classified is unsettled: the US CFTC's case against My Forex
Funds was dismissed with prejudice in May 2025, with sanctions against the
regulator ([Finance Magnates](https://www.financemagnates.com/forex/my-forex-funds-parent-defeats-cftc-in-court-as-judge-imposes-sanctions/)).
A mainnet launch would need legal advice in each market it serves.

## Built

| Part | What it is |
|---|---|
| `crates/orbit-core` | Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity, fill fee, initial margin, risk floor (trailing lock, daily roll, breach test), and the per-tick account engine (market, limit and stop entries, stop loss / take profit brackets, tick cursor, halt on breach). Each tick runs market orders, then brackets (stop loss before take profit), then limit and stop entries; market, stop and stop-loss fills use the tick price, limit and take-profit fills their own price, never better. Brackets can be set on a pending entry, replace earlier brackets from the next tick, and go with their position. Rounding always goes against the trader. Values are bounded (start, notional, usable prices), so no tick can fail on trader input or oracle data; the margin check covers the fill fee. Intents made while an account is behind wait in a small queue and apply at exactly the state the trader could see. Property tests over random configs (resolutions crossing midnight, leverage 1–100, extreme prices and notionals) (with limit, stop and bracket intents placed near the market) check path independence (keeper timing and how far a trader call advanced never change outcomes, including with an oracle that publishes late), that advance never fails and stays in its event budget, that the event history explains the balance, that equity covers margin after every open, that every fill is at the price its order kind allows, idempotency, and that intents only affect future ticks; a coverage test checks the generators reach daily and trailing halts, day rolls, queued intents, limit and stop fills, stop losses, take profits and crossed brackets. |
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place` (market, limit and stop entries, closes, stop loss / take profit brackets), `cancel`, permissionless `advance` (bounded per call) and `advance_many` (up to 8 accounts sharing one call's tick and event budget, for keepers), `view`, and `summary` (the view in a few numbers, for programs). `set_delegate` lets the owner give a key the right to place and cancel orders on one account until a ledger (at most ~30 days), for one-click trading or agents; a delegate can never move money; `revoke_delegate` ends it. A trader call on an account too far behind for one call, or ahead of the oracle's published prices, queues its intent (`intent_queued`) instead of failing; a later advance applies it with the same result. The queue holds 4 intents; a fifth call fails (`QueueFull`) and changes nothing. Ticks are processed only once final (`tick + finality_lag <= now`, lag set per account at opening) and published by the oracle (never past its SEP-40 `last_timestamp`), so neither an early call nor a late feed can skip a price: a late tick only delays processing, and a trader call meanwhile queues. Integration tests run against the real demo oracle. Tests with the release WASM measure one full advance (five positions with brackets, 128 ticks) at about 50M CPU instructions, and a full `advance_many` (eight such accounts, 16 ticks each) at about 58M, both well under the 400M per-transaction limit; CI runs them. |
| `contracts/reflector-adapter` | SEP-40 view of a Reflector feed served only from its own append-only archive, so prices outlive the feed's ~1 day of history and every reader sees the same prices. It archives a fixed list of assets (set at deploy, at most 8). `record` is permissionless: it appends the next ticks (at most 32 per call) in order, only those the feed has published (its `last_timestamp`); a tick the feed never had is a gap, the same for everyone. Its own `last_timestamp` is the archive head, so the venue never processes a tick that has not been archived. Tests: reads come only from the archive; a late tick waits instead of becoming a gap; the venue reaches the same account state whether the feed publishes on time, late, or forgets its history after archiving (removing the venue's cap makes that test fail); a tick archived only after the feed dropped it is a gap for every account, whenever each was advanced. Trust window: each tick must be archived within the feed's ~1 day of history, or it becomes that gap (see SECURITY.md). Release-WASM tests: one `record` of 32 ticks for 3 assets costs about 19M CPU instructions, a full 128-tick advance through the adapter about 56M. On testnet it wraps Reflector's CEX/DEX feed and prices the "standard" product. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| `contracts/prop-challenge` | First program, v1. Products are data (markets, risk limits, phase targets, payout terms, fee; frozen once sold). `join` takes the fee and reserves the product's payout cap in the vault (sales stop when it cannot), then opens a venue account. Phase 1, phase 2 and the funded stage each run on an account of their own, opened at the start balance with the same limits: the trader moves on with `progress` once flat and at target, and the account left behind no longer counts (tests cover a profit and a halt on a passed account, a halt in phase 2, accounts opened by others, and delegates, whose access stays with the old account). A halted account fails the challenge and frees its reserve (`release`, callable by anyone; trader calls record it too). `claim` pays the split of funded profit above a buffer, once the trailing floor has locked, at most once per claim gap, up to what is left of the challenge's lifetime cap (reserved once at join, never topped up); profit already paid for is counted, so it is never paid twice. The demo oracle's series is public, so `sprint` is practice: its lifetime cap (8 XLM) is below its fee (10 XLM), and the deploy script refuses a demo-oracle product where it is not; `standard` on Reflector prices is the real test. `evaluate` returns the stage, generic metrics and the calls available now. `fund_vault`, `withdraw_free` (admin, free funds only), `challenges_of(trader)`. Fee token: the native XLM SAC. Tests cover the full path from join to payout, caps, claim gaps and failures against the real venue and demo oracle. |
| `contracts/mock-program` | Test-only second program (a trading competition; never deployed). Its tests open accounts from it and from prop-challenge on one venue and oracle: the same orders give the same state, and neither program can score, list or release the other's accounts. |
| `packages/contracts` | Typed TypeScript clients generated from the contract WASM (`pnpm gen:clients`); CI fails if they are out of date. Only the SDK imports them. |
| `packages/sdk` | `@orbitprop/sdk`: networks and deployments, keypair signers, `Venue` (reads, market, limit and stop orders, `setBrackets`, cancel, `setDelegate` / `revokeDelegate`, `advance` pinned to an already final tick), `PropChallenge` (products, `join`, `evaluate`, `progress`, `claim`, `release`), a SEP-40 `Oracle` reader, PnL and floor helpers with the core's rounding, a guest key kept in the browser on test networks only, a browser session key for one-click trading, a check that a wallet signed as the right address for the right network, a purchase in USDC bought with XLM on the built-in exchange, trade history, price history and challenge totals from the chain, a typed event reader, exact token units. Contract errors are reported by variant name; a sent transaction with an unknown outcome is reported with its hash (`TxPendingError`) instead of being resent; refusals say why, and busy-RPC or stale-sequence refusals are retried; local keys are re-funded after a network reset. Unit tests offline; an end-to-end run on the local network joins, trades, delegates a session key that sets brackets and places and cancels a limit order, closes (the brackets go with the position) and reads the events back. |
| `apps/keeper` | Keeper, running on Fly.io for testnet (container image `apps/keeper/Dockerfile`): seeds every account from contract state at start (no dependence on event retention), then follows venue events, advances an account when a market order's first tick is final (always first) and sweeps accounts with open positions or conditional orders periodically, a capped number per pass. Due accounts with the same oracle and finality lag go in one `advance_many` call (one by one if a batch fails); accounts opened by another manager, and those a challenge has passed, are skipped; challenges of a program that was replaced are served until they end. Where the deployment has a Reflector adapter it first extends the archive to the feed's latest published tick on every pass (32 ticks per call, up to 10 calls, so it catches up after downtime while the feed still holds them), logs an alert for every gap it archives and when the archive trails the clock by more than an hour, then advances; when a challenge's account halts, it calls the program's `release` (simulated first, so nothing is sent unless the challenge would fail now), which records the failure and returns the reserve to the vault (an end-to-end run on the local network shows it, with a local-only product whose first fill halts the account); failing accounts back off. It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or `--once`). An end-to-end run shows the keeper filling an order the trader never advanced. |
| `apps/web` | Next.js app, hosted on Vercel for testnet and run locally against the local network. The landing page, `/plans`, `/rules` and `/how-it-works` read plans, terms and prices from the contract when they are opened. Wallets: a guest key made in the browser (test networks only), Varial (formerly Freighter), xBull, Albedo, Hana and Rabet through the adapters of Stellar Wallets Kit; every signature is checked to be by the connected address for this network. `/checkout` pays the fee in USDC, or first swaps XLM to exactly the fee on Stellar's built-in exchange. `/dashboard` lists the wallet's challenges; `/account/<id>` is the trading desk: price chart with entries, exits and waiting orders, market, limit and stop orders with stop loss and take profit, positions, orders, trade history with statistics from the account's events, loss floors and target, one-click trading, and the calls the program offers (next stage, claim). When the keeper is late it says so, and a page with a key that signs without prompts writes the prices itself. `/trader/<address>` and `/certificate/<id>` are public records and `/transparency` shows fees, reserves, what the contract holds by the token's own ledger entry, pass rates and rewards. Run in a browser on the local network with a guest key: swap, purchase, a BTC order with a stop loss, its close and the trade history. The extension wallets are not yet tried with their extensions installed. |
| `apps/mcp` | MCP server (stdio) for AI agents, built on the SDK only: read tools (`list_products`, `get_account`, `get_prices`, `verify_account`, `verify_deployment`) and trading tools (`place_order` with optional brackets, `set_brackets`, `close_position`, `cancel_order`) that act only on accounts whose live delegate is the server's key, so an agent can never claim, withdraw or move funds; `advance` archives the price feed if needed, then writes final ticks. Optional per-order notional cap. `demo:agent` is a scripted MCP client that reads, places a bracketed BTC market order, waits for the fill on chain and verifies the account. Unit tests over an in-memory transport; a local end-to-end run checks that a non-delegate key is refused and that the agent's fill verifies clean. Checked on testnet: a fresh owner joined Standard and delegated to a fresh agent key; the demo agent's BTC order filled on chain at Reflector's archived price and verified clean. Setup in `apps/mcp/README.md`. |
| Verify page | `/verify` in the web app, backed by `verifyContracts`, `verifyLinks` and `verifyAccount` in the SDK, reads only the Stellar RPC from the browser: the SHA-256 of the WASM each contract runs against the hash recorded at deploy (a contract without a recorded hash fails), and the functions each exports; how the contracts point at each other on chain (the program's venue and token, each product's oracle, the adapter's feed, whether the demo oracle is sealed); and, for an account, every fill replayed against the engine's fill rules and the oracle (it matches its order; market, close, stop and stop-loss fills at the tick price; limit and take-profit fills at their own price once the tick reaches it; no earlier tick since the order was active would have filled it, allowing for an entry that waits while another open position has no price; a market order fills within its wait for a price; nothing fills after a cancel; the product's fee; a close realizes exactly the PnL from its entry), that no pending, cancelled or bracket order met its trigger without filling, and the on-chain balance against start + realized − fees. Each market's prices are read once per check. Checks it cannot make (events older than the RPC keeps, missing prices) are listed as not verified, apart from broken rules. It does not re-check margin or the daily and trailing limits. Unit tests cover the rules, including fills that break them; the local end-to-end run asserts a clean result for a traded account. The page states what it still trusts (the deployment file, its own code, the RPC). Checked on testnet: a Standard account's BTC market order filled at Reflector's archived price for its tick, written on chain by the hosted keeper, and verifies clean. |
| Testnet deployment | `pnpm deploy:testnet` deploys the contracts (with reflector-adapter where `config/networks.json` names a Reflector feed), adds the products, funds the payout vault from several friendbot keys and runs a smoke trade; addresses and WASM hashes are in `deployments/testnet.json`. The demo oracle on testnet plays a synthetic series. Clicked through on the hosted app with a guest key: join, BTC market order, filled at the next tick and written on chain by the hosted keeper. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate and the CPU budget test on the release WASM; TypeScript typecheck and tests; generated clients checked against the WASM. |

## NOT BUILT

| Part | Planned |
|---|---|
| Live price source | A real historical replay series for the demo product. |
| Web | Signing tried with each extension wallet, browser tests in CI, other languages. |
| Reproducible builds | Build verification by others from source (for example SEP-55 tooling). |
| Mainnet rules | Production rule set with exposure and per-trade profit limits, rolling payout reserve. |
| Full replay check | Replaying an account with the real engine (orbit-core compiled to WASM) in the browser, so margin and halts are checked too. |

## Develop

Requirements: Rust (pinned by `rust-toolchain.toml`, with the `wasm32v1-none`
target), stellar-cli 30.0.1, Node 22 and pnpm (via `corepack enable`). On
Windows, the MSVC C++ build tools are needed to link host code.

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
stellar contract build

# Local network (Docker) and a deploy with a smoke trade
stellar container start local
pnpm deploy:local   # deploys all contracts, adds config/products.toml, joins and trades; writes deployments/local.json
pnpm deploy:testnet # the same on testnet (friendbot-funded keys in .orbit/); writes deployments/testnet.json
pnpm deploy:testnet -- --wasm-from-ci <run id>   # deploy the release WASMs a CI run built, after checking their hashes
pnpm deploy:testnet -- --program-only            # replace only prop-challenge (venue and oracles stay)
pnpm deploy:testnet -- --retire                  # finish one that stopped: old products off, free funds moved

# TypeScript
pnpm i
pnpm gen:clients    # regenerate packages/contracts from the WASM
pnpm lint && pnpm test
pnpm e2e            # SDK, MCP, keeper and web (in Edge or Chrome) end-to-end; needs the local network and pnpm deploy:local
pnpm mcp            # MCP server over stdio (see apps/mcp/README.md)
pnpm keeper         # the keeper (local when deployments/local.json exists, else testnet)
pnpm --filter @orbitprop/web dev   # web app on http://localhost:3100
```

The v1 design is kept for history in `legacy/`.

## License

MIT, see [LICENSE](LICENSE).
