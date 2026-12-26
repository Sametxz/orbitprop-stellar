# OrdealProp

**A prop firm that can't change its mind.** Traders buy a trading challenge,
and a contract on Stellar keeps the account, checks the rules and pays the
reward. The rules of a plan can never change, the most you can earn is set
aside when you buy, and anyone can replay every fill. An ordeal was a trial
in which no person gave the verdict; here a contract gives it.

**Try it:** https://ordealprop.vercel.app (testnet, no wallet needed) ·
**Run it:** `pnpm i`, then `pnpm demo` · **Missing:** [NOT BUILT](#not-built)

We found no other trading evaluation on Stellar (searched in December 2026).
What sets it apart:

- **The whole account runs in the contract:** orders, fills, margin, loss
  limits and the verdict. Who runs the keeper, and when, cannot change a
  result (`path_independence` in `crates/ordeal-core/tests/engine_props.rs`).
- **Nobody profits from a late price.** An order never gets a price that
  existed when it was sent, and no order is picked by the price it gets
  (`crates/ordeal-core/tests/blind_fills.rs`). Filled at the last price on
  chain instead, a simple bot passed both phases in 92 % of its attempts
  (eleven days to 16 Dec 2026; `scripts/stale-price.mjs` replays the latest).
- **Each buyer's maximum reward is reserved** in the transaction that sells
  the challenge. The admin cannot withdraw it.

![The trading page of a 10K challenge on real prices: a BTC candle chart with an open long, its stop loss, its take profit and both loss limits drawn as lines, a bar for each rule on top, and the open positions below.](apps/web/public/landing/desk.webp)

*The trading terminal of challenge 99 (10K, phase 1) on 26 Dec 2026.*

> **Status:** a hackathon entry that works from purchase to payout on testnet,
> with test money only and without an outside audit. So far every payout was
> on Sprint, the demo; nobody has passed a plan on real prices yet
> (26 Dec 2026, [current count](https://ordealprop.vercel.app/transparency)).

## Try it in about 5 minutes

1. Open [Plans](https://ordealprop.vercel.app/plans) and choose **Sprint**.
2. Connect a **Guest key**: the browser makes a testnet key and the friendbot
   funds it.
3. Tick that you accept the terms, then press "Swap about … XLM and buy". It
   swaps XLM to the fee on Stellar's built-in exchange and buys the challenge.
4. In the terminal, buy or sell BTC or ETH with a size of 1,000 to 4,800. The
   order fills at the next 10-second price. Add a stop loss if you like, then
   close.
5. Open "Verify this account" in the menu: the page replays every fill from
   public data.
6. At a balance of 1,005 press "Go to phase 2". A new account opens at 1,000.

| Plans | Prices | Phase 1, phase 2 | An order fills after |
|---|---|---|---|
| **Sprint**, the demo | Made up and public in advance, so its largest reward (8) is below its fee (10) | +0.5 %, +1 % | up to about 20 s |
| **10K, 25K, 50K, 100K** | Real BTC, ETH, SOL and XLM prices from Reflector, averages of 5 minutes | +5 %, +8 % | 6 to 11 min |

Each stage (phase 1, phase 2, funded) starts on a new account of the plan's
size.

## How to run

You need Node 22 and pnpm (`corepack enable`). No Docker, stellar-cli or
keys: the contracts are on testnet. **The one command is `pnpm demo`.**

```sh
pnpm i
pnpm demo        # ~2 min: a fresh friendbot key buys a Sprint challenge and trades a full loop on testnet
pnpm showcase    # ~10 min: from purchase to a payout on chain
pnpm proofs      # ~2 min: cheat attempts, put on chain as failed transactions (skips the one that needs the admin's key)
pnpm orders      # 8 to 32 min: every kind of order, compared with the rules written down a second time
pnpm crowd       # 15 to 40 min: five traders at once, and what the contracts must refuse
```

The web app, the keeper and the MCP server for AI agents, against testnet:

```sh
pnpm build                          # ~1 min
pnpm --filter @ordealprop/web dev   # http://localhost:3100
pnpm keeper
pnpm mcp                            # setup in apps/mcp/README.md
```

They need no environment variables. `ORDEAL_NETWORK` chooses `local` or
`testnet`; keys the scripts make stay in the gitignored `.ordeal/` folder.
Tests, the local network and deploying: [docs/develop.md](docs/develop.md).

## On testnet

| What | Transaction |
|---|---|
| Challenge bought, its largest reward reserved | [`f348e3ec41…`](https://stellar.expert/explorer/testnet/tx/f348e3ec41528437837dc802ed72b4d6db927ea19bdc5b215502fddd45bd77b2) |
| Phase 1 passed, new account opened | [`f35901b3a0…`](https://stellar.expert/explorer/testnet/tx/f35901b3a0432756eee9481612dc52fdd70d0d4a9314c0ec9529cc4cda9bd1a3) |
| 8 USDC claimed by the trader from the vault | [`f53ae7d86c…`](https://stellar.expert/explorer/testnet/tx/f53ae7d86cac4f502e4a1f20fe414a523b055bdb6f644a08a3ee77264b3e50f7) |
| The admin tries to withdraw reserved funds: refused | [`20ac12aa9a…`](https://stellar.expert/explorer/testnet/tx/20ac12aa9ad92af38677c6b71a89dd818eb813f551132887929660873a3599cd) |
| An agent's key tries to extend its own access: refused | [`ccbf72de05…`](https://stellar.expert/explorer/testnet/tx/ccbf72de056a8919f1270e24d3950639a23b4282090b19ebf73631cc9293d958) |

The first three are [challenge 3](https://ordealprop.vercel.app/account/3),
which went from purchase to payout in 9 min 14 s
(8 min 4 s in the latest run, on 26 Dec 2026). All runs, step by step:
[docs/testnet-runs.md](docs/testnet-runs.md).

| Contract | Address | Role | WASM sha256 |
|---|---|---|---|
| `venue` | [`CCIBGKYQ6QNQQAIJINA2CE4U3ZAREC6YRZ6I3CSMWOQU3CLIBFMSD47B`](https://stellar.expert/explorer/testnet/contract/CCIBGKYQ6QNQQAIJINA2CE4U3ZAREC6YRZ6I3CSMWOQU3CLIBFMSD47B) | Trading core: accounts, orders, ticks | `f3433162aabf…` |
| `prop_challenge` | [`CCTMX3VNNGZVIOVJKZZVP3NJXCVW4CYUHTQWUOAF5Z25ISSJL7DCNVAT`](https://stellar.expert/explorer/testnet/contract/CCTMX3VNNGZVIOVJKZZVP3NJXCVW4CYUHTQWUOAF5Z25ISSJL7DCNVAT) | Challenge program and payout vault (test USDC) | `5a851f94a207…` |
| `reflector_adapter` | [`CDGX5EPXXVJAVAXHAWUUK7A6D7YU5RRLI6IGRVNF4XHLSKC56XO3SIOS`](https://stellar.expert/explorer/testnet/contract/CDGX5EPXXVJAVAXHAWUUK7A6D7YU5RRLI6IGRVNF4XHLSKC56XO3SIOS) | Archive of Reflector's BTC, ETH, SOL and XLM prices for the 10K to 100K plans | `8150e3ec1131…` |
| `demo_oracle` | [`CAK74M3N4ML5N6IAI7BQ5UBQJKSXKGPPT4KOVBRMDNKN74PANVVI3GHY`](https://stellar.expert/explorer/testnet/contract/CAK74M3N4ML5N6IAI7BQ5UBQJKSXKGPPT4KOVBRMDNKN74PANVVI3GHY) | Sealed synthetic series for Sprint | `ffe485bb4c2c…` |

Venue and oracles have no admin, and no contract can be upgraded.
[`/verify`](https://ordealprop.vercel.app/verify) compares each contract's
code on chain with these hashes, which
[CI run 51065809281](https://github.com/Sametxz/ordealprop/actions/runs/51065809281)
recorded. **To get the same hashes, build commit `ddab92e`:** `main` is ahead
of the deployed venue and program by two small fixes that keep a contract's
storage alive longer. They change no rule, so we did not replace contracts on
which challenges are running. That commit still carries the project's first
name, OrbitProp; it became OrdealProp on 26 Dec 2026.

To check that the files came from this repository's CI, which signed them
(GitHub keeps them until March 2027):

```sh
gh run download 51065809281 -R Sametxz/ordealprop -n release-wasm -D wasm
gh attestation verify wasm/target/wasm32v1-none/release/venue.wasm -R Sametxz/ordealprop
```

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
    USDC[("test USDC (SAC)")]
  end
  AD -->|"prices"| VE
  DO -->|"prices"| VE
  PC -->|"open_account as manager"| VE
  OP -.->|"open_account as manager"| VE
  PC -->|"fees in, payouts out"| USDC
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

- **The venue** runs every account by the same fixed rules: orders, fills,
  margin, loss limits, halts. It never calls a program.
- **Programs** sell what runs on the venue. `prop_challenge` opens an account
  per phase, checks targets, keeps the vault and pays claims. A second one
  (`contracts/mock-program`, tests only) shows that the venue does not depend
  on the first.
- **Prices** come from a SEP-40 oracle named in the plan. Reflector's are
  copied into an archive that nobody can rewrite.
- **Time** advances in ticks. Anyone may call `advance`; our keeper does.

What you have to trust, what was attacked, and known limits:
[SECURITY.md](SECURITY.md).

## Who it is for

**Traders who buy evaluation challenges.** They pay a fee, trade a simulated
account under loss limits and, after passing, get a share of the profit.
Business Insider cites [an estimate](https://finance.yahoo.com/news/inside-12-billion-prop-trading-183001184.html)
of around $12 billion for the industry.
What they can seldom check is whether the firm will keep its word:

- 14 % of 100,000 traders at 10 firms passed and 7 % ever got a payout
  ([2024](https://www.financemagnates.com/forex/exclusive-only-7-of-300000-prop-trading-accounts-achieved-payouts/)).
- Firms have [changed rules after the sale](https://financemagnates.com/forex/prop-firm-fundingticks-faces-massive-backlash-after-retroactive-rule-change/)
  (2025) and [suspended payouts](https://www.financemagnates.com/forex/prop-trading-firm-the-funded-trader-cites-internal-audit-to-suspend-payouts/)
  (2024), and [80 to 100 may have closed](https://www.financemagnates.com/forex/exclusive-80-100-prop-firms-wiped-out-in-2024s-industry-collapse/)
  in 2024.
- They already take payouts on chain: the ten largest firms' wallets sent
  [$115 million in Q1 2026](https://www.financemagnates.com/forex/analysis/prop-firm-crypto-payouts-doubled-to-115-million-in-q1-2026-but-growth-has-stalled-since-december/),
  mostly payouts.

OrdealProp does not make challenges easier. It makes the rules, the verdict and
the money checkable, before and after paying. We have no proof of demand yet:
the challenges sold so far are mostly our own tests.

**Later, firms and communities (planned, not built).** An exchange's
competition or a trading course could run its own program on the same venue
and reuse the engine, the price archive and most of the verifier. The keeper
would have to learn to follow it.

**Why Stellar.** On testnet on 17 Dec 2026, writing a fill on chain cost
0.0006 XLM in fees, placing the order 0.33 and buying the challenge 2.74,
mostly rent for storage, whose price moves (0.52 on 26 Dec). Reflector's
prices are on chain, fees and payouts are an ordinary Stellar asset, and the
built-in exchange turns XLM into exactly the fee.

### How it compares

Propr and Hypernova are the commercial firms nearest to this: public reserves,
and every payout on chain. Read on their own pages on 26 Dec 2026 (Propr's
[rules](https://www.propr.xyz/rules) and [funded terms](https://www.propr.xyz/funded-terms),
Hypernova's [smart contract](https://hypernova.xyz/docs/smart-contract) and
[payouts](https://hypernova.xyz/docs/payouts) pages); both can change.

| | Propr | Hypernova | OrdealProp |
|---|---|---|---|
| Where do my trades live? | On its own system, as signals from a simulated account. It may copy one to Hyperliquid, where that copy is public. | On its own system. The account's rules, its equity when you are flat and each payout are written to Arbitrum. | In the contract: every order, fill and balance. |
| Who says that I passed, or lost? | Its own risk engine. | Its own risk engine, which writes the result to the contract. | The contract, from your orders and the prices. |
| Who can hold back a payout? | The firm. Its terms call payouts discretionary, and it makes none before an identity check. | The firm. Payouts are automatic after an identity check, but a risk or compliance check can hold one. | Nobody at OrdealProp. You sign the claim and the contract pays. (Circle, who issues the token, could freeze any address.) |
| What is there to pay me with? | A public reserve for all traders together. | A public reserve for all traders together. | Your own maximum, set aside when you buy. |

**They are ahead** in what traders feel first: they pay real money, over 5
million dollars each by their own count, fill orders at live prices and list
100 markets and more. OrdealProp has four markets on a test network.

Two open-source projects also let a contract judge the trader, and were there
before us (read on 26 Dec 2026):

- [PropFund](https://github.com/NO7r34L/PropFund.eth) (Base Sepolia) opens,
  closes and judges evaluation trades in a contract, with a key for agents.
  Evaluation is free. A trade fills at the latest price already on chain; here
  it waits for one made after the order.
- [Mandate](https://github.com/Abhist17/mandate) (Monad testnet) gives out
  capital of liquidity providers under risk terms that anyone may enforce, for
  a bounty. It sells no challenge, so nothing is reserved for a buyer.

### Does the business add up? Not with today's numbers

Traders are covered: what each can earn is in the vault before they trade. The
seller is not. We modelled traders with no skill at all, on prices that move at
random (`node scripts/odds.mjs`, offline):

| A trader at random, with leverage | Gets the whole reward | Average payout on 10K (fee 99) | on 100K (fee 549) |
|---|---|---|---|
| 1x | 15.7 % | 126 | 1,260 |
| 2x | 10.9 % | 87 | 870 |
| 5x | 6.0 % | 48 | 484 |

A patient trader who knows nothing would gain on every plan, at the
seller's cost. Fees and caps are set for a demo where money has no value. With
real money the same contracts would need plans with higher fees, lower caps or
tighter rules, until this table shows a loss in every line; a plan is data, so
that needs no new code. Income would be fees less payouts.

### Regulation and the way to mainnet

Nothing here is offered for real money, and how paid challenges are classed is
unsettled. Regulators have warned consumers about them:
[Belgium's FSMA](https://www.fsma.be/en/warnings/fsma-warns-consumers-against-shadow-investment-game)
and [Italy's Consob](https://www.consob.it/web/consob-and-its-activities/w/press-release-of-28-july-2024),
both in 2024. Both object to the game-like side, and Consob had complaints of
profit shares that were not paid. In the US, the CFTC's case against My Forex Funds was [dismissed with prejudice](https://www.financemagnates.com/forex/my-forex-funds-parent-defeats-cftc-in-court-as-judge-imposes-sanctions/)
in May 2025. Before mainnet, in this order:

1. Legal advice for each country it would serve, with age and country checks.
2. Plans whose numbers add up (above), and a limit on how much one person buys.
3. An outside audit of the contracts.
4. A second price source and faster fills (see below).

## Built

| Part | What it is |
|---|---|
| `crates/ordeal-core` | The engine: fixed-point maths and the per-tick account rules, in pure `no_std` Rust. Property-tested |
| `contracts/venue` | Trading core: accounts, orders, ticks, delegate keys. No admin |
| `contracts/prop-challenge` | The challenge program: plans, phases, vault, claims |
| `contracts/reflector-adapter` | Append-only archive of Reflector's prices |
| `contracts/demo-oracle` | Sealed series of made-up prices for Sprint |
| `contracts/mock-program` | A second program on the venue, for tests only |
| `packages/sdk` | TypeScript SDK, with a second version of the rules that replays an account. The only user of the generated clients in `packages/contracts` |
| `apps/web` | The site: plans, checkout, trading terminal, `/verify`, `/transparency`, `/status` |
| `apps/keeper` | Writes due prices and fills; runs on Fly.io |
| `apps/mcp` | MCP server with which an AI agent trades with a key that can never move money |
| CI | Format, lint, tests, size and network limits of the contracts, end-to-end runs on a local network |

Each in detail, with what was tested and how: [docs/parts.md](docs/parts.md).

## NOT BUILT

| Part | Planned |
|---|---|
| Faster fills on real prices | Signed prices, so that an order fills in well under a minute. [Pyth Pro](https://docs.pyth.network/price-feeds/pro/contract-addresses) and [Chainlink's Data Streams](https://docs.chain.link/data-streams/supported-networks) both have a verifier on Stellar testnet; Pyth's suits our rules best, since it signs the price of one exact second. Reading either takes a key or subscription that we do not have, and another price adapter; the venue stays as it is. |
| Real prices for Sprint | A series of real past prices in place of the made-up one. |
| Web | Signing tried with each extension wallet, other languages. |
| Builds vouched for by others | A third party that builds the contracts from source and confirms the hashes (for example SEP-55 tooling). Our own builds repeat: a Windows computer and CI's Linux made the same files from one commit. |
| Mainnet rules | Production rule set with exposure and per-trade profit limits, rolling payout reserve. |

An earlier design, in the folders that commit `2883894` names, was removed
from the repository and its history: README files, plans and an
`.env.example`, no code. All code here was written from 14 Dec 2026 on.

## License

MIT, see [LICENSE](LICENSE). One dependency of the web app is not permissive:
[`@creit.tech/xbull-wallet-connect`](https://github.com/Creit-Tech/xBull-Wallet-Connect)
(AGPL-3.0), which the wallet kit loads for xBull.
