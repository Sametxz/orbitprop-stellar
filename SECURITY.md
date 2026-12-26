# Security

OrdealProp runs on the Stellar **testnet** only. Its tokens have no value,
and the code has not had an external audit. Do not reuse its keys or
contracts with real funds.

## Reporting a problem

Use GitHub's private vulnerability reporting on this repository
(Security → Report a vulnerability). Please do not open a public issue for
a security problem.

## What you trust, and what you do not

The goal is that an account's outcome depends only on the trader's orders
(with the ledger times they were placed) and the oracle's prices, and that
anyone can check it. Here is who can affect what.

| Party | Can | Cannot | Check it with |
|---|---|---|---|
| `venue` contract | Run accounts by fixed rules | Be changed: it has no admin and no upgrade function | `/verify` (WASM hash, exported functions) |
| `prop_challenge` admin | Add products; switch their sale on or off; withdraw vault funds not reserved for payouts | Upgrade the contract (no upgrade function); change a product once it is added, sold or not; end, change or pay a challenge; touch reserved payout funds. Each challenge's payouts are bounded by its lifetime cap, reserved at join | `/verify` (hash, wiring, vault, cap below fee on the demo product) |
| Anyone | Fund the vault; advance any account; extend the Reflector archive; record that a challenge is over (`release`); open venue accounts as their own manager, in any owner's name (the venue checks only the manager), so a list of accounts by owner must also filter by manager (the app lists them through the program) | Change an outcome: advancing and archiving only choose when final ticks are written, and `release` does nothing while the challenge goes on. Not archiving a tick within the feed's history does lose that price for everyone (see "Trust window") | Core property tests; `verify_account` |
| Keeper (ours, on Fly.io) | Choose when accounts are advanced, the archive is extended and the end of a challenge is recorded | Change outcomes; a trader or anyone can do the same instead. It archives prices first in every pass and follows only accounts our programs opened; after a restart it reads past everybody else's 200 at a time, so opening many does not hold up prices or orders. If it stays down for about a day and nobody else archives, ticks are lost as gaps (see "Trust window") | The account page advances by itself when the keeper falls behind (guest and one-click keys; with another wallet it offers a button) |
| Delegate key (one-click session or an agent) | Place, change and cancel orders on one account until a ledger; that includes trading badly: it can lose the challenge and pay trading fees | Claim payouts, withdraw or move funds; outlive its ledger or the owner's revoke (orders it left stay in force until they are cancelled). The MCP server's `ORDEAL_AGENT_MAX_NOTIONAL` is a limit of that server, not of the contract. The server refuses accounts our programs did not open, since a stranger can open one with texts and prices of their own and name the agent's key its delegate. A stranger can also buy a challenge and name the agent's key its delegate, to have it traded on the agent's fees: `ORDEAL_AGENT_OWNER` makes the server refuse every other owner's accounts, and without it `my_accounts` shows each account's owner | `get_account` shows the delegate and its last ledger |
| Reflector's operators | Publish the prices of the 10K to 100K plans | Rewrite a price once it is archived | `/verify` shows the feed address and the newest prices next to Chainlink's. The contracts take a price as it comes (see "If something stops") |
| `demo_oracle` (Sprint plan) | Serve a synthetic series loaded before sealing. The whole series is public, so anyone can know every future price: Sprint is a demo, and its lifetime payout cap (8 USDC) is below its fee (10 USDC), so knowing the future does not pay. The plans on Reflector are the real test | Change it: sealing removed its admin | `/verify` (sealed, series hash) |
| Web app server | Choose which contract ids the page reads and serve the page's code. That code can read the guest and one-click keys the page keeps in the browser (test networks only) and sign with them | Sign with a wallet without your approval in that wallet. A script from elsewhere does not run: every address has a content security policy, and pages may only talk to the network's servers | The same checks from the SDK (`verifyContracts`, `verifyLinks`, `verifyAccount`) with your own deployment file |
| RPC providers (SDF; Ankr when SDF's is down or unhealthy) | Answer reads and simulations, possibly wrongly; be down (the web server, and the keeper after repeated failures, then use the other; a page, the MCP server and the scripts keep the RPC they started with) | Forge a signed transaction, or get more signed than the call itself (see "What gets signed"); take over from a working SDF RPC (a fallback is used only when SDF's fails its health and passphrase check, never for reporting a later ledger) | Run the SDK checks against another RPC |

## What gets signed

A signature covers a call and whatever the call reaches, if that asks for
it. The price source of an account is a contract too, and one that is called
while a signature is in use could ask to move the signer's tokens under the
same one. Two independent things prevent it:

- **The contracts** ask for a signature only after their last call to a
  price source. A signature covers the one call, and the tokens the signer
  pays with it: the fee for `join`, the amount for `fund_vault`.
- **The SDK** checks each transaction before any key signs it, also one that
  signs without asking, because it is an RPC's simulation that says what a
  signature covers and what the call costs:
  - The signature covers the one call it is for and nothing below it. Buying
    a challenge or funding the vault may also move tokens: exactly the token
    and the amount the signer was shown.
  - The network fee is at most 20 XLM (ours came to 5.3 at most), or 400 on
    the test network, where XLM is free and storing something gets dear at
    once when the network is full. The transaction expires after one to three
    minutes. A clock more than a day behind the network's is refused. When
    the RPC says the clock is behind, the call is signed once more with that
    much more time; if that one is refused too, it is reported as open until
    its time bound, since only the RPC's word says it will not land, and it is
    never signed again.
  - A purchase that failed is not sent again by itself.

## Accounts of a challenge

- Every stage (phase 1, phase 2, funded) runs on its own venue account that
  starts at the plan's size. Only the program opens it, only when the
  account before it is up to date, flat and at its target, and only with the
  trader's signature. Profit is never carried over, and a passed account no
  longer counts: what happens on it afterwards changes nothing.
- The venue has no admin and cannot tell who should own an account, so
  anyone can open accounts in anyone's name. The program never accepts
  those: it uses only the accounts it opened itself.
- A delegate key is set per account. It does not follow the challenge to the
  next account; the owner sets it again.
- Each program's accounts are numbered in a row of their own, so nobody who
  opens accounts elsewhere can move the number of a program's next one. If
  other customers of the same program buy or move on between a purchase's
  simulation and its ledger, the number does move on. The SDK leaves room
  for 4 of them; with more, the transaction fails without taking the fee and
  has to be signed again. To cause that on purpose somebody would have to
  buy more than 4 challenges per ledger.
- **Unused challenges end.** When a trader has placed and cancelled nothing
  for 30 days (7 on Sprint), the account expires: its positions close at
  their last prices and its orders are cancelled. That also holds for a
  stage that reached its target but was never moved on from. The payout
  reserve then returns to the vault, so nobody can lock it up for good by
  buying challenges and leaving them. A payout that is due at that moment
  stays reserved for the trader until it is claimed, without a time limit.

## Prices and time

- An order fills at a tick after it was placed, never at one that has
  passed.
- A tick counts once it is final: `tick + finality_lag <= now` (360 s for
  the plans on Reflector), **and** the oracle has it (its SEP-40
  `last_timestamp`). A late feed delays processing; it never lets a tick be
  skipped. Trader calls made meanwhile queue (at most 4) and apply with the
  same result.
- What Reflector publishes for a time is the average of the trades in the
  five minutes *before* it. The archive serves it under the time those five
  minutes begin, so the price an order gets is made of trades nobody had
  made when it was placed. Such an order therefore fills 6 to 11 minutes
  after it was placed.
- **Why not the last price on chain?** It can be old, and whoever watches an
  exchange sees by how much. Chainlink's feeds on Stellar, for example, get a
  new price when the market has moved by 0.5 %.
  `scripts/stale-price.mjs` replays eleven days of them (testnet, run on
  16 Dec 2026): a bot that is filled at once wins 88 % of its trades and
  passes both phases in 92 % of 239 starts, half of those within four hours.
  Filled at the first price made after its order, it wins 51 %. So
  Chainlink's prices fill nothing; `/verify` shows them next to ours as a
  second opinion.
- **No order is picked by the price it gets.** An average lags the market:
  when the average of five minutes says that a stop was reached, the market
  has on average gone half as far again. Filled at that price, a stop would
  be a bargain, without anybody knowing the future: in our tests a bot that
  only places stops around a price moving at random gained 0.09 to 0.11 % a
  trade that way, against 0.09 % in fees. So a stop or stop loss that a price
  reaches becomes a market order, and the price after that one fills it. The
  margin an entry may use is counted at the prices before its own, and a
  limit keeps its margin from later ones whether it is reached or not, so
  that margin does not do the picking either. One exit is left at the price
  that caused it: an account that breaks a loss limit is closed there. A
  challenge whose account ended like that is paid nothing, and no later
  program on the venue may pay or rank by what such an account has left.
- The archive copies the feed in order and only what the feed has published.
  A tick the feed never had is a gap for everyone. A feed that does not
  answer, or no longer looks like the one the archive began with, makes no
  gaps: the archive waits for it. A price that is missing while the others
  are there becomes a gap only once the feed has gone on to the next tick.
- **A market without prices.** A position keeps the last price its market
  had. Equity, margin and the loss limits go on using it, so a silent market
  does not switch the limits off. A market order waits a few ticks for a
  price and is then cancelled.
- **Trust window.** Reflector keeps about a day of history. A tick must be
  archived within that day; if nobody archives it in time (the keeper is
  down and nobody else calls `record`), it is archived as a gap. The gap is
  the same for every account, because the venue reads only the archive and
  never runs past its head, so it cannot make outcomes depend on timing;
  but a price the feed did publish is then lost (a crash in that tick
  would not count). The keeper archives on every pass and logs an alert
  for each gap it archives and when the archive trails the clock by more
  than an hour.
- Archived prices live in persistent storage extended to the network's
  maximum TTL on each write. If an entry expires, reads fail until someone
  restores it; an expired price is never read as missing.

## If something stops

| What stops | What happens |
|---|---|
| The trader | The account expires after 30 days (Sprint: 7) and its reserve is freed; a payout that is due stays theirs (see "Unused challenges end") |
| Our keeper | Nothing is lost for most of a day, only later. Anyone may advance an account, extend the price archive or record an end, and the account page does it when the keeper is late |
| Reflector, for a while | Accounts wait and orders queue. Nothing is skipped |
| Reflector, for good | The archive waits two days for each price and then goes on without it. Positions can be closed at their last price once it is a day old, and accounts nobody uses expire as always. Fees are not refunded |
| Reflector's honesty: it publishes a wrong price | It counts. The archive copies what the feed says, and nobody can take a price back. Every five minutes the keeper compares the newest prices with Chainlink's on Stellar and logs an alert when a market is more than 2 % apart (in 53 hours of December 2026 it was never more than 1 %), so that the admin can stop selling the plans that use it. Running challenges go on with it. `/verify` shows the same comparison. SOL has no Chainlink feed on testnet |
| One market of the feed | Its positions count at their last price, its market orders are cancelled after a few ticks, the other markets go on |
| The RPC | The web server and the keeper use the second one. A transaction whose outcome nobody can tell is reported as open, with its hash; a purchase is never sent a second time |
| The website | It only makes calls to the contracts. The SDK, the scripts and the MCP server make the same ones |
| The vault's free funds | No further challenge can be sold. Those sold have their payouts reserved |
| The admin | No new products and no withdrawals. Sold challenges, payouts and the recording of ends need no admin |
| Room on the network | What a new entry costs rises steeply once the network stores more than its target, and our contracts pay for the longest time it allows. If that is more than a transaction can offer (429 XLM), nobody can buy, move on to the next phase or archive a new row of prices; accounts can still be advanced. On 22 Dec 2026 the test network was that full: our keeper archived nothing from 10:40 to 18:40 UTC, then caught up, and no price was lost. Had it lasted about a day, prices would have become gaps (see "Trust window"). Only new contracts that pay for a shorter time would change this |
| An entry's time in storage | The network archives an entry that nobody has written to for one to six months. Calls that need it fail until somebody restores it; nothing is lost or read as missing. The venue and the program extend their own instance whenever they save an account or a challenge, so one that was replaced stays live while what it sold runs on (the contracts now on testnet, deployed from commit ddab92e before this was changed, do so only when they open an account or sell a challenge). The demo oracle's `extend_ttl` keeps its series live; anyone may call it |

## What was attacked

The tests below play an attacker and run in CI. `pnpm proofs` puts some of
the attempts on testnet as failed transactions; `/verify` lists them.

| Attempt | What holds | Test |
|---|---|---|
| Call every function that changes something without a signature, or with the wrong one | Nothing changes: no state, no balance | `nobody_gets_anything_without_the_right_signature` in `contracts/prop-challenge/src/attack_test.rs` |
| Long random games in which traders who know the prices to come, strangers and the admin do whatever the contracts let them | The vault's books are right after every move; every account ends like a twin that only its trader ever touched; when all have left, nothing is locked up | `hostile_worlds_keep_the_books_and_the_outcomes`, same file |
| A price source that asks for its callers' tokens | It gets nothing | `a_price_source_cannot_use_the_signature_of_a_call_that_reads_it`, same file |
| Order just before a price, knowing most of its trades | The order gets the next window's price | `past_trades_do_not_tell_the_fill_price` in `contracts/reflector-adapter/src/test.rs` |
| Choose when, how far and by whom an account is advanced, or when a price is archived | Same outcome | `path_independence` in `crates/ordeal-core/tests/engine_props.rs`, `venue_outcome_does_not_depend_on_when_the_feed_publishes_or_is_archived` in the adapter's tests |
| Have a stop, a stop loss or one's own margin pick the orders that get a good price | A price goes to the same orders whatever it is, and bots that try earn nothing before fees | `crates/ordeal-core/tests/blind_fills.rs` |
| Archive a tick while the feed has only some of its prices, to make gaps of the others | The archive waits for them until the feed goes on | `nobody_makes_a_gap_of_a_price_that_is_on_its_way` in the adapter's tests |
| Call from so deep inside other contracts that the price source cannot answer, to have an account taken for up to date | It is not reported as up to date, so no program acts on it | `an_account_is_not_settled_if_its_price_source_is_silent` in `contracts/venue/src/test.rs` |
| Make a market silent, or wait for it, to escape a loss limit | The last price counts | `a_market_without_prices_does_not_switch_the_loss_limits_off` in `crates/ordeal-core/src/engine.rs` |
| Take more than the cap with a price series that is known in full | The cap holds | `a_known_series_cannot_take_more_than_the_cap` in `contracts/prop-challenge/src/test.rs` |
| Sit at a target and move on long after the account's time is up | The next phase is closed from that second on | `a_passed_phase_nobody_moves_on_from_expires`, same file |
| Trade on, or profit from, an account the challenge has left, or one opened in somebody's name | It does not count | `a_passed_account_no_longer_counts`, `accounts_opened_by_others_never_count`, same file |
| Leave out any event of an account, or change any figure the venue writes or stores by the least amount; backdate an order, answer requests out of turn or against the rules, fill a stop at the price that reached it, let an order outlive its cancel | The verifier notices | `packages/sdk/test/audit.test.ts` |
| An RPC that has more signed than the call | Nothing is signed | `packages/sdk/test/covers.test.ts` |

## Known limits

- **Fees and payout caps are set for a testnet demo.** Passing takes no
  proof of skill: whoever trades at random sometimes passes. On these plans
  that even pays on average: a model of traders without skill
  (`node scripts/odds.mjs`) gives 126 test USDC back for the 10K plan's fee
  of 99, and 1,260 for the 100K plan's 549, when they trade patiently and
  without leverage. No trader is short of a payout for it, since each is
  reserved, but the vault pays the difference. With real money, fees and caps
  would have to be set so that it does not pay.
- **A stop loss closes one price late:** at the one after the price that
  reached it, which is five minutes later on the Reflector plans and ten
  seconds on Sprint. The loss can be larger than planned, and the account can
  break a loss limit in between, which ends the challenge.
- **Orders of a revoked delegate** stay in force, and so do up to four
  requests still waiting in the queue, until the owner cancels them.
- **Both sides of one market.** Whoever holds both and closes the winning
  half has a higher balance while the other half still loses. That can lock
  the max-loss floor, and with it open the way to a payout, before there is a
  profit of that size. Closing the losing half just before midnight (UTC)
  gives the next day a lower start, and so a lower daily limit. The payout
  cap bounds what either is worth.
- **After a day without prices** a position can be closed at its last price.
  A trader who knows from elsewhere that the market has fallen avoids that
  loss. The payout cap bounds what it is worth.
- **A reserve is held for as long as its challenge goes on.** An order
  placed or cancelled every 30 days (7 on Sprint) is enough for that, so
  whoever pays enough fees can keep the vault's free funds reserved, and then
  nothing more is sold.
- **The admin's key** is fixed at deployment. It can be replaced only through
  the signers of its own Stellar account, where several can be required.
- **The payment token** is Circle's test USDC. Its issuer could freeze the
  vault, and payouts would wait until it is released.
- **Tokens sent to a contract by mistake** stay there. `fund_vault` is the
  way to add to the vault.

## Replaced contracts

No contract has an upgrade function, so a fix ships as a new contract. The
old program's products are switched off and its free vault funds move to the
new one. Funds reserved for challenges already bought stay with the old
program, and those challenges keep running under the old code.
`deployments/<network>.json` lists what was replaced.

- **A new program on the same venue** (`deploy.mjs --program-only`): our
  keeper serves the old program's challenges until they end, and goes on
  archiving prices for them if the price archive was replaced too. The web
  app lists challenges through the current program only; of an address with
  challenges on a program before it, it says how many and where, and
  `/transparency` names every program that was replaced.
- **A new venue** (`deploy.mjs`): our keeper and web app serve the current
  one. Anyone can still advance accounts on an earlier one, extend its price
  archive and claim from its program, with the code of the commit it was
  deployed from. If nobody extends its archive, its prices become gaps after
  about a day.

Three programs were replaced on testnet before. Their products are off and
their free funds are 0:

- `CDTULPW5XOBT62MB2C4UQJKLVOKE2XTUNNBXC62J26VYV7LWXX3KNDI3` (until 17 Dec
  2026), with its venue
  `CCJ7XEYCAWNNKTOE37BGQNYXUDESMRNJSNALGE36GHTZNO4WVYJSCIL7` and price
  archive `CBY5JMXKUNW2G5IONCTS45OKYQTJW5T5KVDLNV5JTLV4LWVCHLIXNQDH`. Known
  holes: the archive gave a price the time at which its five minutes end, so
  an order placed just before that got a price that was mostly known; and a
  stop filled at the very price that reached it, an average the market had
  already left behind, which was worth 9 to 14 hundredths of a per cent a
  trade. A market without prices switched the loss limits off, and an
  account nobody used kept its reserve for ever. The payout cap bounds all
  of it. It holds 33,312 test USDC reserved for its challenges.
- `CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT` (until 16 Dec
  2026), paid in test XLM: phase 2 ran on the same account as phase 1. It
  holds 48 XLM reserved for its challenges.
- `CDTEMT3EG2DY26N2GTKOCUQ5BHA2FCELLPWSHCTPZQJMFMXXDCVVT4TM` (until 15 Dec
  2026), paid in test XLM: it predates the lifetime cap, so its claims top a
  challenge's reserve back up from free funds. It holds 480 XLM reserved for
  challenges bought by the project's own test keys.

## Keys

- Deployer and keeper keys are never in the repository: locally they live
  in the gitignored `.ordeal/`, the hosted keeper's key is a Fly.io secret,
  and the web app has no server-side secrets.
- The guest key and one-click session keys are made in the browser and kept
  in its `localStorage`, unencrypted. That is acceptable on testnet only.
  A session key is a delegate for about a day (17,280 ledgers). Each time
  one-click trading is turned on there is a new one, and turning it off
  deletes it.
- The MCP server trades only for accounts whose live delegate is its key;
  use a key made for the agent, never the owner's, and give it to the server
  in a file (`ORDEAL_AGENT_SECRET_FILE`).
- `deploy.mjs` deploys a reflector-adapter with a new key of its own (since
  18 Dec 2026; the one now on testnet is older). Its constructor
  calls the Reflector feed, which its operators can change, and whatever that
  call asks for would be authorised under the deployment's signature: signed
  by the deployer, the program's admin, it could reach the vault's free funds.

## Verification and its limits

- The venue writes down every request it takes from a trader, or that has to
  wait, with its ledger time. `/verify` and `verifyAccount` work the account
  out again from those and the oracle's prices: whether each request had to
  be taken or refused, and why; when, in which turn and at which price each
  order filled, waited or was cancelled; whether an entry had its margin;
  fees, profits, the balance and the loss limits at every tick; and that the
  account ended at the first limit it broke, or when its time ran out, not
  earlier and not later. What the venue wrote and stores must be what comes
  of that.
- These rules are written a second time for the verifier, in TypeScript, so
  a mistake in one shows against the other. CI compares both on 80 random
  accounts that the engine itself played
  (`crates/ordeal-core/examples/accounts.rs`), and on the same accounts
  tampered with: an event left out, any number off by one, a fill a tick late
  and more have to be found out. Anyone can do that with as many accounts as
  they like:
  `cargo run -q -p ordeal-core --example accounts -- 1000 > more.jsonl`, then
  `ORDEAL_ACCOUNTS=<full path of more.jsonl> pnpm --filter @ordealprop/sdk test`.
  On 17 Dec 2026, when the rules last changed, 5,000 passed, and 200,000
  without the tampering.
- They take the venue's word for what a trader asked for. The proof of that is
  the transaction the trader signed, which is on chain too. A request that is
  refused at once is a failed transaction and leaves no event.
- Public RPCs forget events after about 7 days. Before that,
  `pnpm keep:events` writes those of our two contracts to
  `deployments/<network>-events.json`, and what an RPC no longer has is read
  from there. Nobody has to trust the file. The result of every contract call
  in the ledger is the SHA-256 of what the call returned and emitted; Horizon
  keeps that result long after the events are gone, and every transaction
  taken from the file is compared with it (`packages/sdk/src/kept.ts`). One
  with another hash is a problem, and one that could not be looked up an open
  check. What neither the RPC nor the file has is reported as not checked,
  never as clean.
- The contracts' WASM hashes on chain are compared with those recorded at
  deployment; the README says how CI builds and records them. With the pinned
  toolchain a build repeats: on 17 Dec 2026 a Windows computer and CI's Linux
  made the same four files from one commit, and on 26 Dec a build of ddab92e
  gave again the four hashes that are on chain. So anyone can build the commit
  named in the deployment file and compare. No third party has vouched for a
  build yet.
- With `--wasm-from-ci` the deploy script takes contracts only from a CI run
  of a push to `main`, checks them against the hashes that run recorded and,
  where the repository is public, their signed provenance. CI's actions are
  pinned to commits, and no package younger than three days is installed.
