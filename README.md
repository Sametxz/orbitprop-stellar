# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: early development (hackathon). This README lists only what is built.
> Everything else is in the NOT BUILT table below.

**Try it on testnet:** https://orbitprop.vercel.app. Five plans, paid in test
USDC (or in XLM, which the checkout swaps on Stellar's built-in exchange):

- **Sprint** is the demo: small targets and 10-second prices, so a challenge
  can go from purchase to a payout in about ten minutes. Its prices are a
  public synthetic series, so its payouts stay below its fee.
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
4. Buy or sell BTC or ETH with a size of 1,000 to 4,800. The order fills at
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
pnpm proofs               # ~2 min: cheat attempts put on chain (see below)
```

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
| `prop_challenge` | [`CDTULPW5XOBT62MB2C4UQJKLVOKE2XTUNNBXC62J26VYV7LWXX3KNDI3`](https://stellar.expert/explorer/testnet/contract/CDTULPW5XOBT62MB2C4UQJKLVOKE2XTUNNBXC62J26VYV7LWXX3KNDI3) | Challenge program and payout vault (test USDC) | `4a8e61e2b8dc…` |
| `reflector_adapter` | [`CBY5JMXKUNW2G5IONCTS45OKYQTJW5T5KVDLNV5JTLV4LWVCHLIXNQDH`](https://stellar.expert/explorer/testnet/contract/CBY5JMXKUNW2G5IONCTS45OKYQTJW5T5KVDLNV5JTLV4LWVCHLIXNQDH) | Archive of Reflector's BTC, ETH, SOL and XLM prices for the 10K to 100K plans | `5c617bec971c…` |
| `demo_oracle` | [`CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA`](https://stellar.expert/explorer/testnet/contract/CDJBXAUX5X3EY55WW5XVUJT6COCBDS42SVXO52QTSFLHX3JUEGIZKWKA) | Sealed synthetic series for Sprint | `419981b2b598…` |

`venue`, `prop_challenge` and `reflector_adapter` have the hashes that [CI run 49795940741](https://github.com/Sametxz/orbitprop-stellar/actions/runs/49795940741)
recorded when it built commit d06f5a7. The
deployed `demo_oracle` is older: commit 3a34b09 later replaced its
`unwrap()` calls with error codes (no change in behaviour), so a build of
the current source does not match it.

One `pnpm showcase` run (16 Dec 2026) took a fresh key from purchase to a
payout in **9 min 33 s**. Each stage ran on its own account (13, 15, 16):

| Stage | Reached after | On chain |
|---|---|---|
| Bought with XLM swapped to USDC | 0:14 | swap [`3a1e2090c5…`](https://stellar.expert/explorer/testnet/tx/3a1e2090c51623b7f5cff89ba1fb8f311493cdc08f5907a8625a7b82584a8ff4), join [`b47df2a9ad…`](https://stellar.expert/explorer/testnet/tx/b47df2a9ad5a7a50ecc3e5791a87229eaec8e72beaa2c77193011a742f0cbb85) |
| Phase 1 passed (+0.5 %) | 1:33 | open [`a69d84505d…`](https://stellar.expert/explorer/testnet/tx/a69d84505dcfa8261dac0f7be1f8ec31aae74ef48b0f41e2154afb58f935dd1a), close [`4d3b23fb3d…`](https://stellar.expert/explorer/testnet/tx/4d3b23fb3d147531431256a31ceffc6c0b0c7d8530141a2c0839e45faf0f0809), progress [`179d13e3ab…`](https://stellar.expert/explorer/testnet/tx/179d13e3ab6a85b954ca16623b7061d6a5534ef76385bd2045dc2a7995505576) |
| Phase 2 passed (+1 %), funded | 3:55 | open [`c15d6ad994…`](https://stellar.expert/explorer/testnet/tx/c15d6ad994d07c34c28fa9280b26a35e003a81629b94cc8fd147d13a5c14dde1), close [`55d7740d83…`](https://stellar.expert/explorer/testnet/tx/55d7740d83ad67effff621f1613d1942350ca805a226ae138e8e08b467f7d729), progress [`22e19c6c38…`](https://stellar.expert/explorer/testnet/tx/22e19c6c3844c4d672eb16d9b63708ad540863b0846fb4ed37a92b479f5aa948) |
| 8 USDC paid from the vault | 9:33 | open [`e70bbe0332…`](https://stellar.expert/explorer/testnet/tx/e70bbe033279bb2c14ee1be263f469189a6e1046b2895e230c86f37bdbe41803), close [`261566c254…`](https://stellar.expert/explorer/testnet/tx/261566c254c72b2f525500105df27dd1bf71228e89419a1e486260c63361d48b), claim [`eca1aedb06…`](https://stellar.expert/explorer/testnet/tx/eca1aedb068c14cd3b8686a321c1b2be877ea1c41c856babe8e492a31a474783) |

The SDK verifier finds all three accounts clean. A run can take a few minutes
more or less: five minutes are the plan's wait before a payout, and the rest
depends on where the demo series is.

One `pnpm demo` run (16 Dec 2026):
- join (fee 10 USDC, 8 USDC reserved for payouts): [`3fd59cdc8e…`](https://stellar.expert/explorer/testnet/tx/3fd59cdc8ec795dcd320b5808255a1acdd098a79d0c1e994fe14b32dca1545d9)
- market order: [`50faafb1fc…`](https://stellar.expert/explorer/testnet/tx/50faafb1fcc5551b67bde32bd690f1e690d839c356fd1b060f9ed260f9a327fb), filled by the keeper: [`69d78d55c8…`](https://stellar.expert/explorer/testnet/tx/69d78d55c84745736dea60523afa510b96ab5012c26b5d5eb5c01b1f338459f8)
- stop loss and take profit: [`f2f648ac54…`](https://stellar.expert/explorer/testnet/tx/f2f648ac54db5d2b9f53e8001b79151843689f24d684098ea9c5037403ff2e78)
- limit order, then its cancel: [`dca4b82b0c…`](https://stellar.expert/explorer/testnet/tx/dca4b82b0c2ea50981f045497afdf2e10f515b0bca361021d4f51539abe8c950), [`c99f0a1cdf…`](https://stellar.expert/explorer/testnet/tx/c99f0a1cdf2a6ddce257d302ee57a14536347a5539a9a2f9b700dd1aa3430b73)
- close: [`65c081541e…`](https://stellar.expert/explorer/testnet/tx/65c081541ef8f34d825cc67a3e43d32158e6b65df53ea85b3e2e3eddf224afe9), filled by the keeper: [`5a20b8de1a…`](https://stellar.expert/explorer/testnet/tx/5a20b8de1aea767067f4af50e0f350e7aa44ee603bef25c231eaef05b7b10532)

`pnpm proofs` (16 Dec 2026) tries what should not work, with fresh keys,
and puts each refusal on chain as a failed transaction; `/verify` lists them
and re-checks their status:
- an order placed at 11:06:49 could not use the 11:06:40 price; it filled at
  the next tick's price: [`6e34a3c3be…`](https://stellar.expert/explorer/testnet/tx/6e34a3c3be48dc5b4fef6c1cf9f7f9897a8449686e7708a1edbfb9619590939d)
- a stranger may advance the account ([`7aafa3b7c8…`](https://stellar.expert/explorer/testnet/tx/7aafa3b7c83f1910ca520f8d61847cff731443b2b20080bdab34e8184a64c573)) but not cancel
  its order: refused with `NotOwner`, [`37629b194e…`](https://stellar.expert/explorer/testnet/tx/37629b194e4b4ed099e558842c2352ffc8b4763969a0b8da4267b8ab0247bd64)
- an AI agent's delegate key places orders ([`5400c09a43…`](https://stellar.expert/explorer/testnet/tx/5400c09a433a4f0015e758dfed4fdbdd7187484168cb51d5060088384162caf0)) but cannot
  extend its own access: refused for want of the trader's signature, [`d10d9e6393…`](https://stellar.expert/explorer/testnet/tx/d10d9e6393e4012a00184636d5d5d65db42b48ebab5af370057e35f07adc5b12)
- the program's admin cannot withdraw funds reserved for payouts: refused
  with `InsufficientFree`, [`89eb6f84c6…`](https://stellar.expert/explorer/testnet/tx/89eb6f84c6c199c54a239271a38083a7e9133caec5d1a1b6e0d23aefa407b30c)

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

**For firms and communities (planned, not built).** The venue is shared
infrastructure: a prop firm, an exchange's trading competition or a trading
course can deploy its own program on it and inherit the engine, the price
archive, the keeper and the verifier. Revenue could come from challenge
fees net of payouts, or from a fee per account opened by other programs;
neither is implemented.

**Why Stellar.** Ledgers close about every 5 seconds, and processing ticks
on chain is cheap: in the `pnpm demo` run above, the keeper's advance that
filled the market order cost 0.002 XLM in fees (placing the order cost 0.24
XLM and joining 2.2 XLM, mostly rent for the new storage entries).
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
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place` (market, limit and stop entries, closes, stop loss / take profit brackets), `cancel`, permissionless `advance` (bounded per call) and `advance_many` (up to 8 accounts sharing one call's tick and event budget, for keepers), `view`, and `summary` (the view in a few numbers, for programs). Each manager's accounts are numbered in a row of their own, so nobody else's move the number of its next one. `set_delegate` lets the owner give a key the right to place and cancel orders on one account until a ledger (at most ~30 days), for one-click trading or agents; a delegate can never move money; `revoke_delegate` ends it. Every function that takes a signature asks for it only after its last call to a price source, so a hostile one cannot use it (a test has one try). A trader call on an account too far behind for one call, or ahead of the oracle's published prices, queues its intent (`intent_queued`) instead of failing; a later advance applies it with the same result. The queue holds 4 intents; a fifth call fails (`QueueFull`) and changes nothing. Ticks are processed only once final (`tick + finality_lag <= now`, lag set per account at opening) and published by the oracle (never past its SEP-40 `last_timestamp`), so neither an early call nor a late feed can skip a price: a late tick only delays processing, and a trader call meanwhile queues. An account expires after the time without an order its manager set (0 for never). Integration tests run against the real demo oracle. Tests with the release WASM measure the heaviest calls: one full advance (five positions with brackets, 128 ticks) takes about 51M CPU instructions, 62M over four markets, and a full `advance_many` (eight such accounts, 16 ticks each) about 58M, of the 400M the network allows a transaction. CI fails if one of them needs half of any limit: instructions, memory, entries read and written, bytes written, events. |
| `contracts/reflector-adapter` | SEP-40 view of a Reflector feed served only from its own append-only archive, so prices outlive the feed's ~1 day of history and every reader sees the same prices. Reflector's price for a time is the average of the trades in the five minutes before it; the adapter serves it under the time they begin, so that an order, which fills at a tick after it was placed, never gets a price whose trades could already be seen. It archives a fixed list of assets (set at deploy, at most 8). `record` is permissionless: it appends the next ticks (at most 32 per call) in order, only those the feed has published (its `last_timestamp`); a tick the feed never had is a gap, the same for everyone, and a price that is missing while the others are there becomes one only once the feed has gone on to the next tick. A feed that fails, or no longer has the base, resolution and decimals it began with, makes no gaps: the archive waits for it, at most two days per tick, so that a feed that is gone for good keeps nobody in a position. Its own `last_timestamp` is the archive head, so the venue never processes a tick that has not been archived. Tests: reads come only from the archive; a late tick waits instead of becoming a gap; the venue reaches the same account state whether the feed publishes on time, late, or forgets its history after archiving (removing the venue's cap makes that test fail); a tick archived only after the feed dropped it is a gap for every account, whenever each was advanced; past trades do not tell the price an order will get; a feed that fails for a while or for good. Trust window: each tick must be archived within the feed's ~1 day of history, or it becomes that gap (see SECURITY.md). Release-WASM tests: one `record` of 32 ticks for 4 assets takes about 29M CPU instructions, a full 128-tick advance through the adapter about 61M; they too must stay under half of every limit. On testnet it wraps Reflector's CEX/DEX feed and prices the 10K to 100K plans. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| `contracts/prop-challenge` | First program, v1. Products are data (markets, risk limits, phase targets, payout terms, fee). The admin adds them and switches their sale on or off; nothing else about one can ever change. `join` takes the fee and reserves the product's payout cap in the vault (sales stop when it cannot), then opens a venue account. Phase 1, phase 2 and the funded stage each run on an account of their own, opened at the start balance with the same limits: the trader moves on with `progress` once flat and at target, and the account left behind no longer counts (tests cover a profit and a halt on a passed account, a halt in phase 2, accounts opened by others, and delegates, whose access stays with the old account). A halted account fails the challenge, and one its trader left unused for the product's time (30 days; Sprint 7) ends it; both free the reserve (`release`, callable by anyone; trader calls record it too). A payout that is due when an account expires stays the trader's. `claim` pays the split of funded profit above a buffer, once the trailing floor has locked, at most once per claim gap, up to what is left of the challenge's lifetime cap (reserved once at join, never topped up); profit already paid for is counted, so it is never paid twice. The demo oracle's series is public, so Sprint is a demo: its lifetime cap (8 USDC) is below its fee (10 USDC), and the deploy script refuses a demo-oracle product where it is not; the plans on Reflector prices are the real test. `evaluate` returns the stage, generic metrics and the calls available now. `fund_vault`, `withdraw_free` (admin, free funds only), `challenges_of(trader)`. Fee token: fixed per deployment, test USDC on testnet. Tests cover the full path from join to payout, caps, claim gaps, failures and expiries against the real venue and demo oracle. Attack tests call every function without the right signature, and play random games in which traders who know the prices to come, strangers and the admin do whatever the contracts let them: the books are checked after every move, every account must end like a twin that only its trader touched, and at the end nothing may be locked up. |
| `contracts/mock-program` | Test-only second program (a trading competition; never deployed). Its tests open accounts from it and from prop-challenge on one venue and oracle: the same orders give the same state, and neither program can score, list or release the other's accounts. |
| `packages/contracts` | Typed TypeScript clients generated from the contract WASM (`pnpm gen:clients`); CI fails if they are out of date. Only the SDK imports them. |
| `packages/sdk` | `@orbitprop/sdk`: networks and deployments, keypair signers, `Venue` (reads, market, limit and stop orders, `setBrackets`, cancel, `setDelegate` / `revokeDelegate`, `advance` pinned to an already final tick), `PropChallenge` (products, `join`, `evaluate`, `progress`, `claim`, `release`), a SEP-40 `Oracle` reader, PnL and floor helpers with the core's rounding, a guest key kept in the browser on test networks only, a browser session key for one-click trading, a check that a wallet signed as the right address for the right network, a purchase in USDC bought with XLM on the built-in exchange, trade history, price history and challenge totals from the chain, a typed event reader, exact token units. Contract errors are reported by variant name; a sent transaction with an unknown outcome is reported with its hash (`TxPendingError`) instead of being resent; refusals say why, and busy-RPC or stale-sequence refusals are retried; a purchase or stage change leaves room for up to 4 accounts that others open between its simulation and its ledger (checked on the local network for a purchase with one other buyer in between); a trader's write leaves room to settle the prices that become final in that time (21 writes on 10-second prices on testnet: none failed for it or was sent twice); local keys are re-funded after a network reset; nothing is signed that covers more than the one call (and, for a purchase, the fee the buyer was shown), or that may cost more than 20 XLM in network fees. Unit tests offline; an end-to-end run on the local network joins, trades, delegates a session key that sets brackets and places and cancels a limit order, closes (the brackets go with the position) and reads the events back. |
| `apps/keeper` | Keeper, running on Fly.io for testnet (container image `apps/keeper/Dockerfile`): every pass begins with the price archive: it extends it to the feed's latest published tick (32 ticks per call, up to 10 calls, so it catches up after downtime while the feed still holds them) and logs an alert for every gap and when the archive trails the clock by more than an hour. Then it follows the venue's events. After a start it reads the stored challenges of our programs and their accounts once, 200 entries a request and some requests a pass (no dependence on how long events are kept); a test run against testnet compared all 48 accounts with the contracts' own answers and found no difference. Accounts that our programs did not open are not followed, so strangers cannot hold it up. It advances an account when a market order's first tick is final (always first, the longest wait first) and sweeps accounts with open positions or conditional orders, more rarely when their trader has been away, a capped number and at most a minute per pass. Due accounts with the same oracle and finality lag go in one `advance_many` call (one by one if a batch fails); accounts a challenge has passed are skipped; challenges of a program that was replaced are served until they end. It warns when its own key runs low on XLM, and when the newest price of a market is more than 2 % away from Chainlink's on Stellar. When a challenge's account halts, or the time of one nobody uses is up, it calls the program's `release` (simulated first, so nothing is sent unless the challenge would end now; at most 20 a pass), which records the end and returns the reserve to the vault (an end-to-end run on the local network shows it for a halt, with a local-only product whose first fill halts the account; expiry, which takes at least a day, is covered by unit and contract tests only); failing accounts back off. It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or `--once`). An end-to-end run shows the keeper filling an order the trader never advanced. |
| `apps/web` | Next.js app, hosted on Vercel for testnet and run locally against the local network. The landing page, `/plans`, `/rules` and `/how-it-works` read plans, terms and prices from the contract when they are opened. Wallets: a guest key made in the browser (test networks only), Varial (formerly Freighter), xBull, Albedo, Hana and Rabet through the adapters of Stellar Wallets Kit; every signature is checked to be by the connected address for this network. `/checkout` pays the fee in USDC, or first swaps XLM to exactly the fee on Stellar's built-in exchange. `/dashboard` lists the wallet's challenges, and says how many more it has on contracts that were replaced; `/account/<id>` is the trading desk. Chart, order form and positions, orders, history and equity curve share one screen on a computer; a phone shows one of them at a time under the account's figures (equity, balance, open profit, daily loss used, distance to the loss floor and to the target). It has a candlestick chart (drawn with TradingView's open-source Lightweight Charts) in four candle lengths, built only from the oracle prices that orders are checked against, with the high and low of what is on screen, moving averages, the account's fills, entries, waiting orders and the price at which the challenge would end, and stop loss, take profit and entry lines that can be dragged; market, limit and stop orders with stop loss and take profit, and before one is sent its margin, fee, result at both exits, and the price at which each loss limit would be hit; for every position the same two prices and its profit in percent of the position and of the account; a close for one position or all; one-click trading, and the calls the program offers (next stage, claim). Every request shows at once where it stands (being submitted, waiting for which price and how long, filled at what price or refused and why), and fills count in the positions and the history as soon as their price is final, marked while no transaction has written them yet. When the keeper is late it says so, and a page with a key that signs without prompts writes the prices itself. `/trader/<address>` and `/certificate/<id>` are public records and `/transparency` shows fees, reserves, what the contract holds by the token's own ledger entry, pass rates, rewards and the programs that were replaced. The plans and the rules say how long an account may go unused, and the dashboard says so again in the last quarter of that time. Every address has a content security policy: no script from elsewhere runs, and a page talks only to the network's own servers. Run in a browser on the local network with a guest key: swap, purchase, orders and closes, the trade history, agent access, both phases each on its new account, a claimed reward and the certificate. The current desk was run the same way on testnet, again up to the claimed reward (in three runs a market order filled 11 to 16 s after the click), with a waiting order that was cancelled and two positions closed with one button. A 10K plan was bought and traded there in a browser too: its fills, at Reflector's prices, were on screen about 5 s after each price was final (on the contracts before the current ones, which waited 2 to 7 minutes for a price). The extension wallets are not yet tried with their extensions installed. |
| `apps/mcp` | MCP server (stdio) for AI agents, built on the SDK only: read tools (`list_products`, `get_account`, `get_prices`, `verify_account`, `verify_deployment`) and trading tools (`place_order` with optional brackets, `set_brackets`, `close_position`, `cancel_order`) that act only on accounts whose live delegate is the server's key, so an agent can never claim, withdraw or move funds; `advance` archives the price feed if needed, then writes final ticks. Every tool refuses an account that OrbitProp's programs did not open before reading anything of it, so a stranger's texts never reach the model. `get_account` also says at what equity the challenge ends and when, if nobody trades it. An order or exit whose price is on the wrong side of the market, which the venue would fill at once or at that bad price, is refused before it is sent. Optional per-order notional cap. `demo:agent` is a scripted MCP client that reads, places a bracketed BTC market order, waits for the fill on chain and verifies the account. Unit tests over an in-memory transport, among them the refusal of a stranger's account by every tool; a local end-to-end run checks that a non-delegate key is refused and that the agent's fill verifies clean. Checked on testnet: a fresh owner bought a 10K plan and delegated to a fresh agent key; the demo agent's BTC order filled on chain at Reflector's archived price and verified clean. Setup in `apps/mcp/README.md`. |
| Verify page | `/verify` in the web app, backed by `verifyContracts`, `verifyLinks` and `verifyAccount` in the SDK, reads only the Stellar RPC from the browser: the SHA-256 of the WASM each contract runs against the hash recorded at deploy (a contract without a recorded hash fails), and the functions each exports; how the contracts point at each other on chain (the program's venue and token, each product's oracle, the adapter's feed, whether the demo oracle is sealed); the newest price of each market next to the one Chainlink had on Stellar at the same time (`secondOpinion`; testnet has no Chainlink feed of SOL); and, for an account, every fill replayed against the engine's fill rules and the oracle (it matches its order; market orders and closes fill at the first price that counts for them, stops and stop losses at the one after the price that reached them, which an event names, limits and take profits at their own price once the tick reaches it; it was not due earlier; a market order fills within its wait for a price; nothing fills after a cancel; the product's fee; a close realizes exactly the PnL from its entry), that no order that is waiting or was cancelled should have filled, that the reason a cancel gives was there, and the on-chain balance against start + realized − fees. Each market's prices are read once per check. It also replays the loss limits tick by tick: the account must have ended at the first limit it broke or when its time was up, not earlier, not later, and not gone on after it. Checks it cannot make (events older than the RPC keeps, missing prices) are listed as not verified, apart from broken rules. It does not re-check margin. Its rules are a second version of the engine's, so the tests run it on 40 random accounts that the engine itself played (`crates/orbit-core/examples/accounts.rs`) and on the same accounts tampered with: a price one unit off, a fill a tick late or left out, a stop filled at the price that reached it, a false reason for a cancel, an end that comes early, late or without a reason. Unit tests cover the rules, including fills that break them; the local end-to-end run asserts a clean result for a traded account. The page states what it still trusts (the deployment file, its own code, the RPC). Checked on testnet: a 10K account's BTC market order filled at Reflector's archived price for its tick, written on chain by the hosted keeper, and verifies clean. |
| Testnet deployment | `pnpm deploy:testnet` deploys the contracts (with reflector-adapter where `config/networks.json` names a Reflector feed), adds the products, funds the payout vault from several friendbot keys and runs a smoke trade; addresses and WASM hashes are in `deployments/testnet.json`. The demo oracle on testnet plays a synthetic series. The full loop and the cheat attempts above ran against it. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate, and the heaviest calls of the release WASM against the network's limits; TypeScript typecheck and tests; generated clients checked against the WASM, and the verifier's random accounts against the engine; then two deployments to a local network, the second in place of the first as on testnet, the end-to-end runs of the SDK, MCP server, keeper and web app (in Chrome) on the second, and the retirement of the first. Actions are pinned to commits and downloaded tools to their checksums. |

## NOT BUILT

| Part | Planned |
|---|---|
| Faster fills on real prices | Pyth Pro and Chainlink's Data Streams sign prices all the time, so an order could fill in well under a minute. Both have a verifier on Stellar testnet that accepts a genuine signed price and refuses a changed one (tried by simulation). Pyth's suits our rules best: it signs the price of one exact second, all four coins in one message. Reading either takes a key or subscription that we do not have. It would mean another price adapter; the venue stays as it is. |
| Live price source | A real historical replay series for the demo product. |
| Web | Signing tried with each extension wallet, other languages. |
| Builds vouched for by others | A third party that builds the contracts from source and confirms the hashes (for example SEP-55 tooling). Our own builds repeat: a Windows computer and CI's Linux made the same files from one commit. |
| Mainnet rules | Production rule set with exposure and per-trade profit limits, rolling payout reserve. |
| Full replay check | Replaying an account with the real engine (orbit-core compiled to WASM) in the browser, so margin is checked too. |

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
