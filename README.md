# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: a hackathon entry that works from purchase to payout on testnet,
> with test money only and without an outside audit. This README lists only
> what is built. Everything else is in the NOT BUILT table below.

![The trading page of a 10K challenge on real prices: a BTC candle chart with an open long, its stop loss, its take profit and both loss limits drawn as lines, the room left above each limit on top, and the open positions below.](apps/web/public/landing/desk.webp)

*The trading terminal of challenge 11 (10K, phase 1) on 18 Dec 2026.*

**Try it on testnet:** https://orbitprop.vercel.app. Five plans, paid in test
USDC (or in XLM, which the checkout swaps on Stellar's built-in exchange):

- **Sprint** is the demo: small targets and 10-second prices, so a challenge
  can go from purchase to a payout in about ten minutes. Its prices are made
  up and public in advance, so its payouts stay below its fee.
- **10K, 25K, 50K and 100K** run on real BTC, ETH, SOL and XLM prices from
  Reflector's public feed. Its prices are 5-minute averages, and an order
  only gets one made after it, so it fills 6 to 11 minutes later.

Every plan has the same three stages, **each on a new account** that starts at
the plan's size: phase 1 (+5 %), phase 2 (+8 %), then a funded account whose
profit is shared. Sprint uses +0.5 % and +1 %. A keeper runs on Fly.io.

## Test it in about 5 minutes

No wallet, no install, nothing to sign:

1. Open https://orbitprop.vercel.app/plans and choose Sprint.
2. Connect a **Guest key**: the browser makes a testnet key and the friendbot
   funds it.
3. Press "Swap about … XLM and buy". One click swaps XLM to the fee and buys
   the challenge.
4. In the trading terminal, buy or sell BTC or ETH with a size of 1,000 to 4,800. The order fills at
   the next 10-second price. Add a stop loss if you like, then close.
5. Open "Verify this account yourself": the page replays every fill from
   public data.
6. At a balance of 1,005 press "Go to phase 2". A new account opens at 1,000.

Passing depends on your trades, as it should. To see the whole way to a
payout without trading yourself, run `pnpm showcase` below.

## How to run

Nothing to install for the hosted app above. To run it yourself you need
Node 22 and pnpm (`corepack enable`); no Docker, stellar-cli or keys: the
contracts are already on testnet.

```sh
pnpm i
pnpm demo                 # ~2 min: a fresh friendbot key buys a Sprint challenge and trades a full loop on testnet
pnpm demo -- --10k        # adds the 10K plan on Reflector prices (its orders fill after 6 to 11 minutes: 12 to 22 more)
pnpm showcase             # ~10 min: a Sprint challenge from purchase to an on-chain payout, with the time of each stage
pnpm orders               # 8 to 32 min: every kind of order made to happen on two Sprint challenges, checked (see below)
pnpm proofs               # ~2 min: cheat attempts put on chain (see below)
pnpm crowd                # 15 to 40 min: five traders at once, two to a payout, two losses, a 10K with an agent's key (see below)
```

On 18 Dec 2026 `pnpm i`, `pnpm demo` (60 s) and `pnpm proofs` (102 s; without
the deployer key it skips the admin's attempt) ran on a fresh clone with no
keys, and so did the MCP server's read tools, built as in
[apps/mcp/README.md](apps/mcp/README.md).

`pnpm showcase` takes a fresh key through phase 1, phase 2 and a funded
account to a claim. It trades with foresight: the demo oracle's series is
public by design, and the script recomputes it (after checking it against
the prices on chain). That is why Sprint is a demo: its payout cap (8 USDC)
is below its fee (10 USDC). Five of its minutes are the plan's wait between
payouts; the rest depends on where the series is.

`pnpm demo` buys a challenge, opens a market order, sets a stop loss and
take profit, rests a limit order and cancels it, closes, and evaluates the
challenge. It prints a Stellar Expert link for every transaction. The
hosted keeper writes the fills; if it is late, the script advances the
account itself (anyone may).

`pnpm orders` makes every kind of order happen on two Sprint challenges,
at prices it knows the public demo series will reach a minute or two
later. It plays both accounts a second time by the rules as written down
in `scripts/lib/rules.mjs`, from nothing but its own requests and the
series, and stops if the venue, the SDK's trade history or its verifier
says anything else, down to the last unit.

`pnpm crowd` runs five traders at once, each with a fresh friendbot key:
two Sprints from purchase to a claimed payout, one lost in phase 1 and
one in phase 2 by the max-loss floor, and a 10K on Reflector's prices
traded by its owner and by an agent's key until that key is revoked. On
the way it sends what the contracts must refuse (a next stage before the
target or with a position open, a claim before the floor locks, before
the gap and past the lifetime cap, a stranger's or the agent's claim,
an order after the end) and checks every account with the SDK's
verifier. On 18 Dec 2026 two runs (13 and 30 min) bought 8 challenges,
paid 2 rewards of 8 test USDC (each the Sprint's whole cap), ended 3
challenges, saw 21 refusals, each with the error the rules name, and the
verifier agreed on all 13 accounts. Sprint orders showed as filled 5 to
11 s after they landed; on 10K, 515 and 551 s, as its 5-minute prices
and their 6-minute lag make them.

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
| `venue` | [`CCIBGKYQ6QNQQAIJINA2CE4U3ZAREC6YRZ6I3CSMWOQU3CLIBFMSD47B`](https://stellar.expert/explorer/testnet/contract/CCIBGKYQ6QNQQAIJINA2CE4U3ZAREC6YRZ6I3CSMWOQU3CLIBFMSD47B) | Trading core: accounts, orders, ticks | `f3433162aabf…` |
| `prop_challenge` | [`CCTMX3VNNGZVIOVJKZZVP3NJXCVW4CYUHTQWUOAF5Z25ISSJL7DCNVAT`](https://stellar.expert/explorer/testnet/contract/CCTMX3VNNGZVIOVJKZZVP3NJXCVW4CYUHTQWUOAF5Z25ISSJL7DCNVAT) | Challenge program and payout vault (test USDC) | `5a851f94a207…` |
| `reflector_adapter` | [`CDGX5EPXXVJAVAXHAWUUK7A6D7YU5RRLI6IGRVNF4XHLSKC56XO3SIOS`](https://stellar.expert/explorer/testnet/contract/CDGX5EPXXVJAVAXHAWUUK7A6D7YU5RRLI6IGRVNF4XHLSKC56XO3SIOS) | Archive of Reflector's BTC, ETH, SOL and XLM prices for the 10K to 100K plans | `8150e3ec1131…` |
| `demo_oracle` | [`CAK74M3N4ML5N6IAI7BQ5UBQJKSXKGPPT4KOVBRMDNKN74PANVVI3GHY`](https://stellar.expert/explorer/testnet/contract/CAK74M3N4ML5N6IAI7BQ5UBQJKSXKGPPT4KOVBRMDNKN74PANVVI3GHY) | Sealed synthetic series for Sprint | `ffe485bb4c2c…` |

All four have the hashes that [CI run 50044027962](https://github.com/Sametxz/orbitprop-stellar/actions/runs/50044027962)
recorded when it built commit ddab92e. They took the place of an earlier
set on 17 Dec 2026; "Replaced contracts" in [SECURITY.md](SECURITY.md) says why.

One `pnpm showcase` run (17 Dec 2026) took a fresh key from purchase to a
payout in **9 min 14 s**. It is [challenge 3](https://orbitprop.vercel.app/account/3), and
each stage ran on an account of its own in the venue (3, 5 and 6):

| Stage | Reached after | On chain |
|---|---|---|
| Bought with XLM swapped to USDC | 0:15 | swap [`7b18d81e44…`](https://stellar.expert/explorer/testnet/tx/7b18d81e44d80ab77f469bf066d4eb0207184f49e2c900e4475b2a745434b117), join [`f348e3ec41…`](https://stellar.expert/explorer/testnet/tx/f348e3ec41528437837dc802ed72b4d6db927ea19bdc5b215502fddd45bd77b2) |
| Phase 1 passed (+0.5 %) | 3:00 | open [`ed0cde7845…`](https://stellar.expert/explorer/testnet/tx/ed0cde784542e974708b507670d2f08c1431489894a178e7f625a95c780ddd3d), close [`358a7b1e52…`](https://stellar.expert/explorer/testnet/tx/358a7b1e52b63196638114ab6c839eee91b69d03a202365aa20be5dc0c575400), progress [`f35901b3a0…`](https://stellar.expert/explorer/testnet/tx/f35901b3a0432756eee9481612dc52fdd70d0d4a9314c0ec9529cc4cda9bd1a3) |
| Phase 2 passed (+1 %), funded | 4:10 | open [`790544aa7b…`](https://stellar.expert/explorer/testnet/tx/790544aa7b228ebd452f28bf0683c6b4f273e3a40c3ff212f8f33ba1c9c8954a), close [`08a4f97c12…`](https://stellar.expert/explorer/testnet/tx/08a4f97c1238724a4525ea4fbc0dac621da50af1dde2d74137dc430156b8c15c), progress [`f3797dc357…`](https://stellar.expert/explorer/testnet/tx/f3797dc3575b4b5bd20b0962a790e3caa7abc915eefabf5580093b50b7d72db3) |
| 8 USDC paid from the vault | 9:14 | open [`ac25b87316…`](https://stellar.expert/explorer/testnet/tx/ac25b873161017d64a964598475aafbf1ba7e6808f3d293fb1962d5a0148c689), close [`1082c604ea…`](https://stellar.expert/explorer/testnet/tx/1082c604ea6a5f65517f10439b9942523a77ed3146f5a502e2dbdbb535074217), claim [`f53ae7d86c…`](https://stellar.expert/explorer/testnet/tx/f53ae7d86cac4f502e4a1f20fe414a523b055bdb6f644a08a3ee77264b3e50f7) |

The SDK verifier finds all three accounts clean. A run can take a few minutes
more or less: five minutes are the plan's wait before a payout, and the rest
depends on where the demo series is.

One `pnpm demo` run (17 Dec 2026):
- join (fee 10 USDC, 8 USDC reserved for payouts): [`1663d15564…`](https://stellar.expert/explorer/testnet/tx/1663d1556448fd552ebb0d40c4b9adea205d463ca6c15846d9544963444a7930)
- market order: [`646def7ee3…`](https://stellar.expert/explorer/testnet/tx/646def7ee38da0c3ed24443d84977e7fb40b0b2ff2ad359f2b3404f92815b1ef), filled by the keeper: [`cae5097c3f…`](https://stellar.expert/explorer/testnet/tx/cae5097c3f14d5bddfdb08f0a23e605aca3b6beb1fc532d9e979bdfba85a35ee)
- stop loss and take profit: [`6690ed1cae…`](https://stellar.expert/explorer/testnet/tx/6690ed1caea10b0a9721a5713b3765beca23e371ef1974631f6c059c68c524d2)
- limit order, then its cancel: [`7c1e3287b0…`](https://stellar.expert/explorer/testnet/tx/7c1e3287b06efc2684b90bdac8e8ecd17f50fdac7dea35496e02aaa6e3b3050e), [`d30da14ffd…`](https://stellar.expert/explorer/testnet/tx/d30da14ffd3d6230fe3cf48a244e2d0576d4045b423ecc523bd202b5aadb9362)
- close: [`3631fb341e…`](https://stellar.expert/explorer/testnet/tx/3631fb341ed004c31d801fa15c7625ff51621806e21d46860426f4887c95083a), filled by the keeper: [`63fce3d633…`](https://stellar.expert/explorer/testnet/tx/63fce3d633323ed74923524f26302ecc713bcd0ce6ffad3007e8425ab2a6ed1a)

With `--10k` it also trades a 10K plan on real prices. On 17 Dec 2026 a
market order placed at 12:30:44 UTC ([`f9b313b81a…`](https://stellar.expert/explorer/testnet/tx/f9b313b81a39540c75b739c357096b6b85fcb543904492737a2408b9fbe85dc6)) got
the BTC price of 12:35, which was final at 12:41:00; the keeper wrote the
fill at 12:41:09 ([`3f014c12b8…`](https://stellar.expert/explorer/testnet/tx/3f014c12b8ec0f9c8f1fd94d5aa2ca61d9f233e3fac759183ea9c6e20c42a0cb)). The close took as long
([`31d17d2770…`](https://stellar.expert/explorer/testnet/tx/31d17d27709f4dad9a0cdd53958bde622a974fdc8fdb33bb2f81cd185de30210), [`c0fbbaea6f…`](https://stellar.expert/explorer/testnet/tx/c0fbbaea6facbd073e1145ce56c39f4f3b1b40f334dea6c78e5ba6d8e72d617e)).
Both prices are the ones in Reflector's contract, to the last digit.

One `pnpm orders` run (18 Dec 2026, 7.6 min) traded
[challenge 37](https://orbitprop.vercel.app/account/37) and
[challenge 38](https://orbitprop.vercel.app/account/38) with a fresh key and
made 54 comparisons with no difference. The links are the orders; the
keeper's advances wrote their fills.
- a limit short of ETH at 3051 ([`1ba2bb14e7…`](https://stellar.expert/explorer/testnet/tx/1ba2bb14e77bd9ba8b972fdaf1ec6df682608646c9824003eea42492a2647577)) filled at exactly 3051 with the market at 3052.05, and its take profit, set while it waited ([`6f300b071c…`](https://stellar.expert/explorer/testnet/tx/6f300b071c48c89a936546079f3d3ec64ca6049625ea116321f44a35f7990a30)), at exactly 3046
- a stop long of XLM at 0.2036 ([`73fa820dd3…`](https://stellar.expert/explorer/testnet/tx/73fa820dd30694b3d4c60aa1f146e9c95ae0c470eec1ed7b9f666836bf57ab11)), reached by 0.203739, filled at the price after it, 0.203565
- a long and a short of BTC at once ([`9684f736b4…`](https://stellar.expert/explorer/testnet/tx/9684f736b4ef01cfdde70537fffa7de9065f8a89676b06c677a290a5b5e3b751), [`894c21e043…`](https://stellar.expert/explorer/testnet/tx/894c21e043367c8d0621f4989db7f0333fa167e0564d405dde8dbf51791d92b0)); one price reached the short's take profit and the long's stop loss, both at 99688 ([`51c5b12538…`](https://stellar.expert/explorer/testnet/tx/51c5b125386f77065ed42bfdfca3944c042ba884949d0a5b4bcd643008c512bc), [`7c2100e85a…`](https://stellar.expert/explorer/testnet/tx/7c2100e85af0406fa5e3bf656e5a7ca19efd2b7228d7026ac60722607e974547)): the take profit filled at 99688, the stop loss at the price after it, 99558.37
- with five slots taken, three of them by waiting entries, a sixth entry failed on chain with `SlotsFull` ([`ca3356d90a…`](https://stellar.expert/explorer/testnet/tx/ca3356d90aef8172a05db2993d5478de71630f09fb9524f4d8a0fa087c8a8d36))
- a waiting limit cancelled ([`e9fd4ea895…`](https://stellar.expert/explorer/testnet/tx/e9fd4ea8957f74d7623aaea2d0a72a871b9ff9476efb018dca828821cb45eafb)), and a market order larger than the free margin allowed, cancelled at its tick ([`be69c315c4…`](https://stellar.expert/explorer/testnet/tx/be69c315c441656543c84bc6e5abcda4d0e6eeb288d8a64e5716f59c3366fa36))
- exits set ([`5f466f52dd…`](https://stellar.expert/explorer/testnet/tx/5f466f52dd35854f02b39c292567c228396493461c5a1c662b809285779b5f4a)), replaced ([`8d760c7b80…`](https://stellar.expert/explorer/testnet/tx/8d760c7b802598c82b2b1c385cb3fa698ca9fbe08e5ff9804f717653604f5c94)) and taken back ([`7cde208aaa…`](https://stellar.expert/explorer/testnet/tx/7cde208aaaadb69fc07ecbb7f993c3fee86dd2070d4d2802ce4d574f2bc09a11)), then a close at market ([`51477487df…`](https://stellar.expert/explorer/testnet/tx/51477487dfcb638e2d8d948fb67d50b789ca409f28aabc42828fd7402332c9d0))
- a stop short of BTC at 99365 ([`1b6a6e9cdf…`](https://stellar.expert/explorer/testnet/tx/1b6a6e9cdfad79e1aaef68b75016594f1dd17b405327c2538502c7bd86a2d048)) that opened at 99195.85, past its own take profit at 99280 ([`c377396167…`](https://stellar.expert/explorer/testnet/tx/c377396167cd6b701c9711034e23fecc87685fb9c4aae354c2911e6ece028b4d)), and was closed by it at once, at 99280
- on challenge 38, a losing long of BTC ([`388b174e3d…`](https://stellar.expert/explorer/testnet/tx/388b174e3d88c247fa4769b310f898a45865c74614d60ad6730d463dd84deffa)) took the equity below the max-loss floor of 980, to 977.66: the account ended, its position closed and its waiting order ([`021548a990…`](https://stellar.expert/explorer/testnet/tx/021548a99018d6c4bd71a9e750882a85527d907be7e64313a425dbf335b53375)) and exits ([`de86d6def9…`](https://stellar.expert/explorer/testnet/tx/de86d6def94c295cb157bfe4d200f4f4e298bca5e4b7e155d9b46e7f4946897d)) cancelled; an order after that was refused (`NotActive`), and `release` ([`979b478301…`](https://stellar.expert/explorer/testnet/tx/979b478301f67d6939d20adc44a8d26c81a142bb2c9f24ba0fda712a29869bb8)) recorded the end and put the 8 USDC reserve back in the vault

For both challenges the SDK's trade history, statistics, equity curve and
verifier agree with the venue.

`pnpm proofs` (17 Dec 2026) tries what should not work, with fresh keys,
and puts each refusal on chain as a failed transaction; `/verify` lists them
and re-checks their status:
- an order placed at 12:09:54 could not use the 12:09:50 price; it filled at
  the next tick's price: [`c08e538a5b…`](https://stellar.expert/explorer/testnet/tx/c08e538a5b2c5eeaa7b4d7e4c674d55a12d95c27c7f5cd3524cc4b403465eecb)
- a stranger may advance the account ([`9df1ed9add…`](https://stellar.expert/explorer/testnet/tx/9df1ed9addf6083a7ef9f7396fcfeb0e5db41ea65b626940affccdce1839b27d)) but not cancel
  its order: refused with `NotOwner`, [`e5d4ba3eca…`](https://stellar.expert/explorer/testnet/tx/e5d4ba3eca8fead88bdbe5bb69f10656bcde473038b3fd90acf7a4e3095b04ea)
- an AI agent's delegate key places orders ([`60b2d2f0bf…`](https://stellar.expert/explorer/testnet/tx/60b2d2f0bf66557e566b1f74ff02060f999a119ac14965b3e8b370b63043366e)) but cannot
  extend its own access: refused for want of the trader's signature, [`ccbf72de05…`](https://stellar.expert/explorer/testnet/tx/ccbf72de056a8919f1270e24d3950639a23b4282090b19ebf73631cc9293d958)
- the program's admin cannot withdraw funds reserved for payouts: refused
  with `InsufficientFree`, [`20ac12aa9a…`](https://stellar.expert/explorer/testnet/tx/20ac12aa9ad92af38677c6b71a89dd818eb813f551132887929660873a3599cd)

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

- **The venue** runs every account by the same fixed rules: orders, fills at
  the oracle's tick price, margin, daily and trailing loss limits, halts, and
  the end of an account nobody uses. It has no admin and no upgrade function,
  and it never calls a program.
- **Programs** sell what runs on the venue. `prop_challenge` opens an account
  per phase as its manager, checks targets, keeps the payout vault and pays
  claims. A second program (tested in `contracts/mock-program`) runs on the
  same venue and cannot touch the first one's accounts.
- **Prices** come from a SEP-40 oracle, fixed per product: Reflector's public
  feed through an archive that keeps every price once written, or the sealed
  demo series. An order always fills at a price made after it was placed.
  Filling at the last price on chain would be faster, and free money for
  whoever watches an exchange: `node scripts/stale-price.mjs` (reads only)
  shows how much. A stop or stop loss that a price reaches fills at the price
  after it, for a similar reason (see "Prices and time" in
  [SECURITY.md](SECURITY.md)).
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

**What OrbitProp changes.** A product can never be changed, only taken off
sale. The price feed is named in the product and archived. Each challenge's payout cap is
reserved in the vault when it is bought, the admin cannot withdraw it, and
the trader claims without anyone's approval. Every fill can be replayed by
anyone (`/verify`). OrbitProp does not make challenges easier to pass; it
makes the odds and the payout checkable before and after paying.

**Nearest rivals.** Propr and Hypernova show more than most firms do:
public reserves, and every payout on chain. The difference is who keeps the
account and decides. Read on their own pages on 17 Dec 2026 (Propr's
[rules](https://www.propr.xyz/rules) and [funded terms](https://www.propr.xyz/funded-terms),
Hypernova's [smart contract](https://hypernova.xyz/docs/smart-contract) and
[payouts](https://hypernova.xyz/docs/payouts) pages); both can change.

| | Propr | Hypernova | OrbitProp |
|---|---|---|---|
| Where do my trades live? | On its own system, as signals from a simulated account. It may copy one to Hyperliquid, where that copy is public. | On its own system. The account's rules, its equity when you are flat and each payout are written to Arbitrum. | In the contract: every order, fill and balance. |
| Who says that I passed, or lost? | Its own risk engine. | Its own risk engine, which writes the result to the contract. | The contract, from your orders and the prices. |
| Who can hold back a payout? | The firm. Its terms call payouts discretionary, and it makes none before an identity check. | The firm. Payouts are automatic after an identity check, but a risk or compliance check can hold one. | Nobody. You sign the claim and the contract pays. |
| What is there to pay me with? | A public reserve for all traders together. | A public reserve for all traders together. | Your own maximum, set aside when you buy. |

Where they are ahead: they pay real money, over 5 million dollars each by
their own count, fill orders at live prices and list 100 markets and more.
OrbitProp runs on a test network with four markets, an order on real prices
takes 6 to 11 minutes to fill, and no outside firm has audited the contracts.

**For firms and communities (planned, not built).** The venue is shared
infrastructure: a prop firm, an exchange's trading competition or a trading
course can deploy its own program on it and inherit the engine, the price
archive, the keeper and the verifier. Revenue could come from challenge
fees net of payouts, or from a fee per account opened by other programs;
neither is implemented.

**Why Stellar.** Ledgers close about every 5 seconds, and processing ticks
on chain is cheap: in the `pnpm demo` run above, the keeper's advance that
filled the market order cost 0.0006 XLM in fees (placing the order cost 0.33
XLM and joining 2.74 XLM, mostly rent for the new storage entries).
Reflector publishes SEP-40 prices on chain. Fees and payouts are transfers
of a regular Stellar asset (Circle's test USDC), and a trader who holds only
XLM swaps to exactly the fee on the built-in exchange. Friendbot lets a new
user start without a wallet.

**Regulation.** Everything here runs on testnet with test tokens. How paid
challenges are classified is unsettled: the US CFTC's case against My Forex
Funds was dismissed with prejudice in May 2025, with sanctions against the
regulator ([Finance Magnates](https://www.financemagnates.com/forex/my-forex-funds-parent-defeats-cftc-in-court-as-judge-imposes-sanctions/)).
A mainnet launch would need legal advice in each market it serves.

## Built

| Part | What it is |
|---|---|
| `crates/orbit-core` | Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity, fill fee, initial margin, risk floor (trailing lock, daily roll, breach test), and the per-tick account engine (market, limit and stop entries, stop loss / take profit brackets, tick cursor, halt on breach, end of an account nobody uses). Each tick runs market orders and stops that an earlier price reached, then brackets (stop loss before take profit), then limit and stop entries. Market orders fill at the tick price, limits and take profits at their own price, never better, and a stop or stop loss at the price after the one that reached it. No order is picked by the price it gets: the margin an entry may use is counted at the prices before its own, and a limit sets its margin aside whether it is reached or not. Brackets can be set on a pending entry, replace earlier brackets from the next tick, and go with their position. Rounding always goes against the trader. Values are bounded (start, notional, usable prices), so no tick can fail on trader input or oracle data; the margin check covers the fill fee. A position keeps the last price its market had, for equity, margin and the loss limits, so a market without prices does not switch the limits off; after a day without one it can be closed at that price. An account whose trader has placed and cancelled nothing for a set time expires: its positions close at their last prices and its orders are cancelled. Intents made while an account is behind wait in a small queue and apply at exactly the state the trader could see. Property tests over random configs (resolutions crossing midnight, leverage 1–100, extreme prices and notionals) (with limit, stop and bracket intents placed near the market) check path independence (keeper timing and how far a trader call advanced never change outcomes, including with an oracle that publishes late), that advance never fails and stays in its event budget, that the event history explains the balance, that equity covers margin after every open, that every fill is at the price its order kind allows, that a price goes to the same orders whatever it is (`tests/blind_fills.rs`, where bots also try to earn from stops, stop losses and margin on a market moving at random, and do not), idempotency, that intents only affect future ticks, and that an account expires exactly when its time since the last accepted intent is up; a coverage test checks the generators reach daily and trailing halts, expiries, day rolls, queued intents, limit and stop fills, stop losses, take profits and crossed brackets. |
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place` (market, limit and stop entries, closes, stop loss / take profit brackets), `cancel`, permissionless `advance` (bounded per call) and `advance_many` (up to 8 accounts sharing one call's tick and event budget, for keepers), `view`, and `summary` (the view in a few numbers, for programs). Each manager's accounts are numbered in a row of their own, so nobody else's move the number of its next one. `set_delegate` lets the owner give a key the right to place and cancel orders on one account until a ledger (at most ~30 days), for one-click trading or agents; a delegate can never move money; `revoke_delegate` ends it. Every function that takes a signature asks for it only after its last call to a price source, so a hostile one cannot use it (a test has one try). A trader call on an account too far behind for one call, or ahead of the oracle's published prices, queues its intent (`intent_queued`) instead of failing; a later advance applies it with the same result. The queue holds 4 intents; a fifth call fails (`QueueFull`) and changes nothing. Ticks are processed only once final (`tick + finality_lag <= now`, lag set per account at opening) and published by the oracle (never past its SEP-40 `last_timestamp`), so neither an early call nor a late feed can skip a price: a late tick only delays processing, and a trader call meanwhile queues. An account expires after the time without an order its manager set (0 for never). Every request it takes leaves an event (`order_placed`, `cancel_accepted`, `intent_queued`), so an account can be worked out again from its events and the prices alone. Integration tests run against the real demo oracle. Tests with the release WASM measure the heaviest calls: one full advance (five positions with brackets, 128 ticks) takes about 51M CPU instructions, 62M over four markets, and a full `advance_many` (eight such accounts, 16 ticks each) about 58M, of the 400M the network allows a transaction. CI fails if one of them needs half of any limit: instructions, memory, entries read and written, bytes written, events. |
| `contracts/reflector-adapter` | SEP-40 view of a Reflector feed served only from its own append-only archive, so prices outlive the feed's ~1 day of history and every reader sees the same prices. Reflector's price for a time is the average of the trades in the five minutes before it; the adapter serves it under the time they begin, so that an order, which fills at a tick after it was placed, never gets a price whose trades could already be seen. It archives a fixed list of assets (set at deploy, at most 8). `record` is permissionless: it appends the next ticks (at most 32 per call) in order, only those the feed has published (its `last_timestamp`); a tick the feed never had is a gap, the same for everyone, and a price that is missing while the others are there becomes one only once the feed has gone on to the next tick. A feed that fails, or no longer has the base, resolution and decimals it began with, makes no gaps: the archive waits for it, at most two days per tick, so that a feed that is gone for good keeps nobody in a position. Its own `last_timestamp` is the archive head, so the venue never processes a tick that has not been archived. Tests: reads come only from the archive; a late tick waits instead of becoming a gap; the venue reaches the same account state whether the feed publishes on time, late, or forgets its history after archiving (removing the venue's cap makes that test fail); a tick archived only after the feed dropped it is a gap for every account, whenever each was advanced; past trades do not tell the price an order will get; a feed that fails for a while or for good. Trust window: each tick must be archived within the feed's ~1 day of history, or it becomes that gap (see SECURITY.md). Release-WASM tests: one `record` of 32 ticks for 4 assets takes about 29M CPU instructions, a full 128-tick advance through the adapter about 61M; they too must stay under half of every limit. On testnet it wraps Reflector's CEX/DEX feed and prices the 10K to 100K plans. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| `contracts/prop-challenge` | First program, v1. Products are data (markets, risk limits, phase targets, payout terms, fee). The admin adds them and switches their sale on or off; nothing else about one can ever change. `join` takes the fee and reserves the product's payout cap in the vault (sales stop when it cannot), then opens a venue account. Phase 1, phase 2 and the funded stage each run on an account of their own, opened at the start balance with the same limits: the trader moves on with `progress` once flat and at target, and the account left behind no longer counts (tests cover a profit and a halt on a passed account, a halt in phase 2, accounts opened by others, and delegates, whose access stays with the old account). A halted account fails the challenge, and one its trader left unused for the product's time (30 days; Sprint 7) ends it; both free the reserve (`release`, callable by anyone; trader calls record it too). A payout that is due when an account expires stays the trader's. `claim` pays the split of funded profit above a buffer, once the trailing floor has locked, at most once per claim gap, up to what is left of the challenge's lifetime cap (reserved once at join, never topped up); profit already paid for is counted, so it is never paid twice. The demo oracle's series is public, so Sprint is a demo: its lifetime cap (8 USDC) is below its fee (10 USDC), and the deploy script refuses a demo-oracle product where it is not; the plans on Reflector prices are the real test. `evaluate` returns the stage, generic metrics and the calls available now. `fund_vault`, `withdraw_free` (admin, free funds only), `challenges_of(trader)`. Fee token: fixed per deployment, test USDC on testnet. Tests cover the full path from join to payout, caps, claim gaps, failures and expiries against the real venue and demo oracle. Attack tests call every function without the right signature, and play random games in which traders who know the prices to come, strangers and the admin do whatever the contracts let them: the books are checked after every move, every account must end like a twin that only its trader touched, and at the end nothing may be locked up. |
| `contracts/mock-program` | Test-only second program (a trading competition; never deployed). Its tests open accounts from it and from prop-challenge on one venue and oracle: the same orders give the same state, and neither program can score, list or release the other's accounts. |
| `packages/contracts` | Typed TypeScript clients generated from the contract WASM (`pnpm gen:clients`); CI fails if they are out of date. Only the SDK imports them. |
| `packages/sdk` | `@orbitprop/sdk`: networks and deployments, keypair signers, `Venue` (reads, market, limit and stop orders, `setBrackets`, cancel, `setDelegate` / `revokeDelegate`, `advance` pinned to an already final tick), `PropChallenge` (products, `join`, `evaluate`, `progress`, `claim`, `release`), a SEP-40 `Oracle` reader, PnL and floor helpers with the core's rounding, a guest key kept in the browser on test networks only, a browser session key for one-click trading, a check that a wallet signed as the right address for the right network, a purchase in USDC bought with XLM on the built-in exchange, trade history, price history and challenge totals from the chain, a typed event reader, exact token units. Contract errors are reported by variant name; a sent transaction with an unknown outcome is reported with its hash (`TxPendingError`) instead of being resent; refusals say why, and busy-RPC or stale-sequence refusals are retried; a purchase or stage change leaves room for up to 4 accounts that others open between its simulation and its ledger (checked on the local network for a purchase with one other buyer in between); a trader's write leaves room to settle the prices that become final in that time (21 writes on 10-second prices on testnet: none failed for it or was sent twice); local keys are re-funded after a network reset; nothing is signed that covers more than the one call (and, for a purchase, the fee the buyer was shown), or that may cost more than 20 XLM in network fees (400 on testnet, where XLM is free and storing something gets dear at once when the network is full). Unit tests offline; an end-to-end run on the local network joins, trades, delegates a session key that sets brackets and places and cancels a limit order, closes (the brackets go with the position) and reads the events back. |
| `apps/keeper` | Keeper, running on Fly.io for testnet (container image `apps/keeper/Dockerfile`): every pass begins with the price archive: it extends it to the feed's latest published tick (32 ticks per call, up to 10 calls, so it catches up after downtime while the feed still holds them) and logs an alert for every gap and when the archive trails the clock by more than an hour. Then it follows the venue's events. After a start it reads the stored challenges of our programs and their accounts once, 200 entries a request and some requests a pass (no dependence on how long events are kept); a test run against testnet compared all 48 accounts with the contracts' own answers and found no difference. Accounts that our programs did not open are not followed, so strangers cannot hold it up. It advances an account when a market order's first tick is final (always first, the longest wait first) and sweeps accounts with open positions or conditional orders, more rarely when their trader has been away, a capped number and at most a minute per pass. Due accounts with the same oracle and finality lag go in one `advance_many` call (one by one if a batch fails); accounts a challenge has passed are skipped; challenges of a program that was replaced are served until they end. It warns when its own key runs low on XLM and, on a test network, gets 10,000 more from the friendbot below 5,000; it warns when the vault can pay the rewards of fewer than 40 more of the largest plan and, on a test network, adds 20,000 USDC bought with friendbot XLM; and it warns when the newest price of a market is more than 2 % away from Chainlink's on Stellar. When a challenge's account halts, or the time of one nobody uses is up, it calls the program's `release` (simulated first, so nothing is sent unless the challenge would end now; at most 20 a pass), which records the end and returns the reserve to the vault (an end-to-end run on the local network shows it for a halt, with a local-only product whose first fill halts the account; expiry, which takes at least a day, is covered by unit and contract tests only); failing accounts back off. It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or `--once`). An end-to-end run shows the keeper filling an order the trader never advanced. |
| `apps/web` | Next.js app, hosted on Vercel for testnet and run locally against the local network. The landing page, `/plans`, `/rules` and `/how-it-works` read plans, terms and prices from the contract when they are opened. Wallets: a guest key made in the browser (test networks only), Varial (formerly Freighter), xBull, Albedo, Hana and Rabet through the adapters of Stellar Wallets Kit; every signature is checked to be by the connected address for this network. `/checkout` pays the fee in USDC, or first swaps XLM to exactly the fee on Stellar's built-in exchange. `/dashboard` lists the wallet's challenges, and says how many more it has on contracts that were replaced; `/account/<id>` is the trading terminal. On a computer it is one screen: a top bar with the account's figures (equity, balance, open profit, free margin) and what is left above the max loss and the daily limit and to the target; the chart; a dock with the markets, the order form and the coming prices; positions, orders, trades, a log and the equity curve below; and a status bar (the network and how fast it answers, how old the last price is, keyboard shortcuts). A phone shows one part at a time (chart, trade, positions, account). The candlestick chart (drawn with TradingView's open-source Lightweight Charts) in four candle lengths is built only from the oracle prices that orders are checked against, with the high and low of what is on screen, averages, bands and RSI, the account's fills, entries and waiting orders, the prices at which the daily limit and the max loss would be hit, a horizontal line, a trend line and a measure, price alerts kept in the browser, stop loss, take profit and entry lines that can be dragged, and a full screen. Market, limit and stop orders with stop loss and take profit, and before one is sent its margin and the margin in use after it, fee, result at both exits in USD and in percent of the start, how many such losses fit before a limit, and the price at which each loss limit would be hit; for every position the same two prices and its profit in percent of the position and of the account; a close for one position or all; a waiting limit or stop can be changed (it is cancelled and put back into the form, and the page says until which price a cancelled order can still fill); one-click trading, an agent's access, and the calls the program offers (next stage, claim). Every request shows at once where it stands (being submitted, waiting for which price and how long, filled at what price or refused and why), and fills count in the positions and the history as soon as their price is final, marked while no transaction has written them yet. When the keeper is late it says so, and a page with a key that signs without prompts writes the prices itself. `/status` works out from the chain whether prices, accounts, keeper and vault are on time, and how full the test network's storage is; every page says so when something is late, and then offers a visitor to write the missing prices and accounts with a key made for that. `/trader/<address>` and `/certificate/<id>` are public records and `/transparency` is a live dashboard read from the contracts and their events (the kept file, then the RPC) and read again every 30 seconds while open (the reader can pause it), with every figure on real prices kept apart from those on Sprint's made-up ones: the latest 25 sales, phases passed, failures, payouts and vault transfers and the latest 15 fills, each with its transaction; fees and sales by plan with each plan's fee and most it can pay; how far the challenges sold got and the pass rates; fill volume, open positions and traders' results by market; funded challenges; every payout, with the median time from funded to first reward; the reserve with what the contract holds by the token's own ledger entry, how many times that covers what is set aside and where it came from; the sums of its events held against the contract's own totals for fees, rewards and what is set aside, and against that ledger entry; and the addresses of every contract, the keeper and the programs that were replaced. Each chart has its numbers in a table under it, and on a phone the tables become cards. The plans and the rules say how long an account may go unused, and the dashboard says so again in the last quarter of that time. Every address has a content security policy: no script from elsewhere runs, and a page talks only to the network's own servers. The terminal was run in a browser on testnet with a guest key on 18 Dec 2026 (`test/e2e/journey.ts`): swap, purchase, the layout on a computer and a phone, the chart's candle lengths and a dragged stop loss, a market order (in two runs filled 14.0 s after the click both times, closed 16.7 and 17.3 s after), the trade history and the equity curve, agent access, the replay on `/verify`, a waiting order that was cancelled, two positions closed with one button, both phases and the funded stage each on its new account, a claimed reward and the certificate. The wallet journey (`test/e2e/wallet-journey.ts`) ran there the same day with Varial and Albedo played where the real ones answer: a refused and then accepted connection, another network and a lock, two signatures for an order with exits, one-click trading on and off, an order signed in Albedo's window and one whose window was closed. On a 10K account the terminal showed a fill at Reflector's price 3.0 s after the price was final. The same journeys on the local network last ran with the trading page before this one. The extension wallets are not yet tried with their extensions installed. |
| `apps/mcp` | MCP server (stdio) for AI agents, built on the SDK only: read tools (`list_products`, `my_accounts`, `get_account`, `get_prices`, `verify_account`, `verify_deployment`) and trading tools (`place_order` with optional brackets, `set_brackets`, `close_position`, `cancel_order`) that act only on accounts whose live delegate is the server's key, so an agent can never claim, withdraw or move funds; `advance` archives the price feed if needed, then writes final ticks. Every tool refuses an account that OrbitProp's programs did not open before reading anything of it, so a stranger's texts never reach the model. `get_account` also says at what equity the challenge ends and when, if nobody trades it. An order or exit whose price is on the wrong side of the market, which the venue would fill at once or at that bad price, is refused before it is sent. Optional per-order notional cap. `demo:agent` is a scripted MCP client that reads, places a bracketed BTC market order, waits for the fill on chain and verifies the account. Unit tests over an in-memory transport, among them the refusal of a stranger's account by every tool; a local end-to-end run checks that a non-delegate key is refused and that the agent's fill verifies clean. Checked on testnet: a fresh owner bought a 10K plan and delegated to a fresh agent key; the demo agent's BTC order filled on chain at Reflector's archived price and verified clean. Setup in `apps/mcp/README.md`. |
| Verify page | `/verify` in the web app, backed by `verifyContracts`, `verifyLinks` and `verifyAccount` in the SDK, reads only public servers of the network from the browser: the SHA-256 of the WASM each contract runs against the hash recorded at deploy (a contract without a recorded hash fails), and the functions each exports; how the contracts point at each other on chain (the program's venue and token, each product's oracle, the adapter's feed, whether the demo oracle is sealed); the newest price of each market next to the one Chainlink had on Stellar at the same time (`secondOpinion`; testnet has no Chainlink feed of SOL); and, for an account, the whole of it worked out again from its trader's requests, which the venue writes down with their ledger times, and the oracle's prices. Each request had to be taken or refused, and for that reason, first in, first out. Each order had to fill, wait or be cancelled at that tick, in that turn and at that price: market orders and closes at the first price that counts for them, stops and stop losses at the one after the price that reached them, which an event names, limits and take profits at their own price once the tick reaches it. Each entry had to have its margin, fees and profits are exact, and the account had to end at the first loss limit it broke or when its time was up, not earlier and not later. What the venue stores has to be what that leaves. Each market's prices are read once per check. Public RPCs forget events after a week, so `pnpm keep:events` writes them to `deployments/testnet-events.json` before that. Nobody has to trust that file: the ledger keeps the SHA-256 of what every contract call returned and emitted, and each transaction read from the file is compared with it, read from Horizon. On 17 Dec 2026 all 27 accounts there were then replayed against an RPC made to forget the first hours: the same result for each, and all 254 transactions from the file matched. Checks it cannot make (missing events or prices) are listed as not verified, apart from broken rules. Its rules are a second version of the engine's, so the tests run it on 80 random accounts that the engine itself played (`crates/orbit-core/examples/accounts.rs`) and on the same accounts tampered with: each event left out, each figure the venue writes or stores off by one, orders backdated, requests answered out of turn or against the rules, stops filled at the price that reached them. Unit tests cover the rules, including fills that break them; the local end-to-end run asserts a clean result for a traded account. The page states what it still trusts (the deployment file, its own code, the RPC). Checked on testnet: a 10K account's BTC market order filled at Reflector's archived price for its tick, written on chain by the hosted keeper, and verifies clean. |
| Testnet deployment | `pnpm deploy:testnet` deploys the contracts (with reflector-adapter where `config/networks.json` names a Reflector feed), adds the products, funds the payout vault from several friendbot keys and runs a smoke trade; addresses and WASM hashes are in `deployments/testnet.json`. The demo oracle on testnet plays a synthetic series. The full loop, every kind of order and the cheat attempts above ran against it. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate, and the heaviest calls of the release WASM against the network's limits; TypeScript typecheck and tests; generated clients checked against the WASM, and the verifier's random accounts against the engine; then two deployments to a local network, the second in place of the first as on testnet, the end-to-end runs of the SDK, MCP server, keeper and web app (in Chrome) on the second, and the retirement of the first. Actions are pinned to commits and downloaded tools to their checksums. |

## NOT BUILT

| Part | Planned |
|---|---|
| Faster fills on real prices | Pyth Pro and Chainlink's Data Streams sign prices all the time, so an order could fill in well under a minute. Both have a verifier on Stellar testnet that accepts a genuine signed price and refuses a changed one (tried by simulation). Pyth's suits our rules best: it signs the price of one exact second, all four coins in one message. Reading either takes a key or subscription that we do not have. It would mean another price adapter; the venue stays as it is. |
| Real prices for Sprint | A series of real past prices in place of the made-up one. |
| Web | Signing tried with each extension wallet, other languages. |
| Builds vouched for by others | A third party that builds the contracts from source and confirms the hashes (for example SEP-55 tooling). Our own builds repeat: a Windows computer and CI's Linux made the same files from one commit. |
| Mainnet rules | Production rule set with exposure and per-trade profit limits, rolling payout reserve. |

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
pnpm deploy:testnet # the same on testnet (friendbot-funded keys in .orbit/); writes deployments/testnet.json and takes the place of the deployment before
pnpm deploy:testnet -- --wasm-from-ci <run id>   # deploy the release WASMs a CI run built, after checking their hashes
pnpm deploy:testnet -- --program-only            # replace only prop-challenge (venue and oracles stay)
pnpm deploy:testnet -- --no-retire               # leave the old program on sale until clients are switched over ...
pnpm deploy:testnet -- --retire                  # ... then this: old products off, free funds moved (also finishes a run that stopped)
pnpm keep:events    # reads only: writes down the contracts' events on testnet, which public RPCs forget after a week, into deployments/testnet-events.json

# TypeScript
pnpm i
pnpm gen:clients    # regenerate packages/contracts from the WASM
pnpm lint && pnpm test
pnpm e2e            # SDK, MCP, keeper and web (in Edge or Chrome) end-to-end; needs the local network and pnpm deploy:local
pnpm --filter @orbitprop/web e2e:testnet   # the web journey on testnet, without Docker; after pnpm build
pnpm mcp            # MCP server over stdio (see apps/mcp/README.md)
pnpm keeper         # the keeper (local when deployments/local.json exists, else testnet)
pnpm --filter @orbitprop/web dev   # web app on http://localhost:3100
```

An earlier design (documents only, no code) was removed from the repository
and its history.

## License

MIT, see [LICENSE](LICENSE).
