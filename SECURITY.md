# Security

OrbitProp runs on the Stellar **testnet** only. Its tokens have no value,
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
| `prop_challenge` admin | Add products; change a product (including its oracle) until the first is sold; switch products on or off; withdraw vault funds not reserved for payouts | Upgrade the contract (no upgrade function); change a sold product; touch reserved payout funds; change any account's rules or outcome. Each challenge's payouts are bounded by its lifetime cap, reserved at join (in the current program; see "Replaced programs") | `/verify` (hash, wiring, vault, cap below fee on the demo product) |
| Anyone | Fund the vault; advance any account; extend the Reflector archive; open venue accounts as their own manager, in any owner's name (the venue checks only the manager), so a list of accounts by owner must also filter by manager (the app lists them through the program) | Change an outcome: advancing and archiving only choose when final ticks are written. Not archiving a tick within the feed's history does lose that price for everyone (see "Trust window") | Core property tests; `verify_account` |
| Keeper (ours, on Fly.io) | Choose when accounts are advanced and the archive is extended | Change outcomes; a trader or anyone can advance instead. It archives prices first in every pass and follows only accounts our programs opened; after a restart it reads past everybody else's 200 at a time, so opening many does not hold up prices or orders. If it stays down for about a day and nobody else archives, ticks are lost as gaps (see "Trust window") | The account page advances by itself when the keeper falls behind (guest and one-click keys; with another wallet it offers a button) |
| Delegate key (one-click session or an agent) | Place, change and cancel orders on one account until a ledger; that includes trading badly: it can lose the challenge and pay trading fees | Claim payouts, withdraw or move funds; outlive its ledger or the owner's revoke. The MCP server's `ORBIT_AGENT_MAX_NOTIONAL` is a limit of that server, not of the contract. The server refuses accounts our programs did not open, since a stranger can open one with texts and prices of their own and name the agent's key its delegate | `get_account` shows the delegate and its last ledger |
| Reflector's operators | Publish the prices of the 10K to 100K plans | Rewrite a price once it is archived | `/verify` shows the feed address; OrbitProp does not check the prices themselves |
| `demo_oracle` (Sprint plan) | Serve a synthetic series loaded before sealing. The whole series is public, so anyone can know every future price: Sprint is a demo, and its lifetime payout cap (8 USDC) is below its fee (10 USDC), so knowing the future does not pay. The plans on Reflector are the real test | Change it: sealing removed its admin | `/verify` (sealed, series hash) |
| Web app server | Choose which contract ids the page reads and serve the page's code. That code can read the guest and one-click keys the page keeps in the browser (test networks only) and sign with them | Sign with a wallet without your approval in that wallet. A script from elsewhere does not run: every address has a content security policy, and pages may only talk to the network's servers | The same checks from the SDK (`verifyContracts`, `verifyLinks`, `verifyAccount`) with your own deployment file |
| RPC providers (SDF; Ankr when SDF's is down or unhealthy) | Answer reads and simulations, possibly wrongly; be down (the web server, and the keeper after repeated failures, then use the other; a page, the MCP server and the scripts keep the RPC they started with) | Forge a signed transaction, or get more signed than the call itself (see "What gets signed"); take over from a working SDF RPC (a fallback is used only when SDF's fails its health and passphrase check, never for reporting a later ledger) | Run the SDK checks against another RPC |

## What gets signed

An RPC's simulation says what a signature covers and what the call costs, and
every contract the call reaches has a say in it: the price source of an
account could ask to move the signer's tokens. So the SDK checks each
transaction before any key signs it, also one that signs without asking:

- The signature covers the one call it is for and nothing below it. Buying a
  challenge may also move the fee: exactly the token and the amount the buyer
  was shown.
- The network fee is at most 20 XLM (ours came to 4.2 at most), and the
  transaction expires after one to three minutes. A clock more than a day
  behind the network's is refused.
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
- Account numbers come from one counter. If others open accounts between a
  purchase's simulation and its ledger, the number moves on. The SDK leaves
  room for 4 such accounts; with more, the transaction fails without taking
  the fee and has to be signed again. Opening an account costs little, so
  somebody willing to open more than 4 per ledger, all the time, can hold up
  purchases and stage changes on purpose. They cannot change or take
  anything. A later venue should derive account numbers from the trader, so
  that nobody else can move them.
- **Idle challenges.** A challenge has no time limit, and its payout reserve
  stays locked until it fails or is paid out. Nobody, the admin included,
  can end an idle one, so abandoned challenges keep part of the vault
  locked. Buying many challenges to leave them idle can use up the free
  funds on purpose, at the price of their fees; sales then stop until
  someone adds funds. Rewards already set aside are not affected.

## Prices and time

- A tick counts once it is final: `tick + finality_lag <= now` (120 s for
  the plans on Reflector), **and** the oracle has published it (its SEP-40
  `last_timestamp`). A late feed delays processing; it never lets a tick be
  skipped. Trader calls made meanwhile queue (at most 4) and apply with the
  same result.
- The Reflector adapter archives the feed in order and only what the feed
  has published. A tick the feed never had is a gap for everyone; a
  missing price never fills a market order beyond its wait.
- **Trust window.** Reflector keeps about a day of history. A tick must be
  archived within that day; if nobody archives it in time (the keeper is
  down and nobody else calls `record`), it is archived as a gap. The gap is
  the same for every account, because the venue reads only the archive and
  never runs past its head, so it cannot make outcomes depend on timing;
  but a price the feed did publish is then lost (a crash in that tick
  would not count). The keeper archives on every pass and logs an alert
  for each gap it archives and when the archive trails the clock by more
  than an hour.
- **Known problem of the deployed adapter.** Reflector's price for a time is
  the average of the trades in the five minutes *before* it. An order still
  gets that price when it is placed seconds before, with nearly all of the
  average known. We measured it on 16 December 2026 over seven hours: a bot
  that followed the last trades would have made 2 to 5 % at 1x leverage. The
  fix is to serve a price under the time its five minutes begin, so that an
  order only gets prices made after it. It needs a new adapter and new
  products, which are not deployed yet. Until then the results of the 10K to
  100K plans do not show skill.
- Archived prices live in persistent storage extended to the network's
  maximum TTL on each write. If an entry expires, reads fail until someone
  restores it; an expired price is never read as missing.

## Replaced programs

`prop_challenge` has no upgrade function, so a fix ships as a new program on
the same venue (`deploy.mjs --program-only`). The old program's products are
switched off and its free vault funds move to the new one; funds reserved
for challenges already bought stay with the old program, and those
challenges keep running under the old code. If the price adapter is
replaced too, the keeper goes on archiving prices in the old one, so no
price is lost for accounts opened on it. `deployments/<network>.json`
lists every replaced program (`prop_challenge.replaces`).

Our keeper serves the challenges of replaced programs until they end, and
anyone can advance them too; the web app lists challenges through the
current program only. Two programs were replaced on testnet. Both were paid
in test XLM, their products are off and their free funds are 0:

- `CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT` (until 16 Dec
  2026): phase 2 ran on the same account as phase 1. It holds 48 XLM
  reserved for its challenges.
- `CDTEMT3EG2DY26N2GTKOCUQ5BHA2FCELLPWSHCTPZQJMFMXXDCVVT4TM` (until 15 Dec
  2026): it predates the lifetime cap, so its claims top a challenge's
  reserve back up from free funds. It holds 480 XLM reserved for challenges
  bought by the project's own test keys.

## Keys

- Deployer and keeper keys are never in the repository: locally they live
  in the gitignored `.orbit/`, the hosted keeper's key is a Fly.io secret,
  and the web app has no server-side secrets.
- The guest key and one-click session keys are made in the browser and kept
  in its `localStorage`, unencrypted. That is acceptable on testnet only.
  A session key is a delegate for about a day (17,280 ledgers). Each time
  one-click trading is turned on there is a new one, and turning it off
  deletes it.
- The MCP server trades only for accounts whose live delegate is its key;
  use a key made for the agent, never the owner's, and give it to the server
  in a file (`ORBIT_AGENT_SECRET_FILE`).

## Verification and its limits

- `/verify` and `verifyAccount` replay every fill against the oracle and
  the engine's fill rules, check that no pending, cancelled or bracket
  order met its trigger without filling, and reconcile the balance.
- They do not re-check margin, the daily and trailing floors or halts.
- They can only read events the RPC still keeps (about 7 days on testnet);
  older accounts are reported as not fully verified rather than as clean.
- The contracts' WASM hashes on chain are compared with those recorded at
  deployment. Builds are not yet reproducible across machines; see the
  README for how CI builds and records them.
- With `--wasm-from-ci` the deploy script takes contracts only from a CI run
  of a push to `main`, checks them against the hashes that run recorded and,
  where the repository is public, their signed provenance. CI's actions are
  pinned to commits, and no package younger than three days is installed.
