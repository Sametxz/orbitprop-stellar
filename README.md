# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: early development (hackathon). This README lists only what is built.
> Everything else is in the NOT BUILT table below.

**Try it on testnet:** https://orbitprop.vercel.app. Choose "Connect Guest key":
the browser makes a testnet key, the friendbot funds it, and nothing asks you
to sign. A keeper runs on Fly.io. The demo oracle plays a synthetic series.

## Built

| Part | What it is |
|---|---|
| `crates/orbit-core` | Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity, fill fee, initial margin, risk floor (trailing lock, daily roll, breach test), and the per-tick account engine (market, limit and stop entries, stop loss / take profit brackets, tick cursor, halt on breach). Each tick runs market orders, then brackets (stop loss before take profit), then limit and stop entries; market, stop and stop-loss fills use the tick price, limit and take-profit fills their own price, never better. Brackets can be set on a pending entry, replace earlier brackets from the next tick, and go with their position. Rounding always goes against the trader. Values are bounded (start, notional, usable prices), so no tick can fail on trader input or oracle data; the margin check covers the fill fee. Intents made while an account is behind wait in a small queue and apply at exactly the state the trader could see. Property tests over random configs (resolutions crossing midnight, leverage 1–100, extreme prices and notionals) (with limit, stop and bracket intents placed near the market) check path independence (keeper timing and how far a trader call advanced never change outcomes, including with an oracle that publishes late), that advance never fails and stays in its event budget, that the event history explains the balance, that equity covers margin after every open, that every fill is at the price its order kind allows, idempotency, and that intents only affect future ticks; a coverage test checks the generators reach daily and trailing halts, day rolls, queued intents, limit and stop fills, stop losses, take profits and crossed brackets. |
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place` (market, limit and stop entries, closes, stop loss / take profit brackets), `cancel`, permissionless `advance` (bounded per call), `view`, and `summary` (the view in a few numbers, for programs). `set_delegate` lets the owner give a key the right to place and cancel orders on one account until a ledger (at most ~30 days), for one-click trading or agents; a delegate can never move money; `revoke_delegate` ends it. A trader call on an account too far behind for one call queues its intent (`intent_queued`) instead of failing; a later advance applies it with the same result. Ticks are processed only once final (`tick + finality_lag <= now`, lag set per account at opening), so an early call can never skip a not-yet-published price. Integration tests run against the real demo oracle. A test with the release WASM measures one full advance (five positions with brackets, 64 ticks) at about 26M CPU instructions, under a quarter of the per-transaction limit; CI runs it. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| `contracts/prop-challenge` | First program, v1. Products are data (markets, risk limits, phase targets, payout terms, fee; frozen once sold). `join` takes the fee and reserves the product's payout cap in the vault (sales stop when it cannot), then opens a venue account. Phase 1 and phase 2 run on that account with cumulative profit targets; the trader moves on with `progress` once flat and at target, and passing phase 2 opens a fresh funded account. A halted account fails the challenge and frees its reserve (`release`, callable by anyone; trader calls record it too). `claim` pays the split of funded profit above a buffer, once the trailing floor has locked, up to the reserve, then tops the reserve up from free funds; profit already paid for is counted, so it is never paid twice. `evaluate` returns the stage, generic metrics and the calls available now. `fund_vault`, `withdraw_free` (admin, free funds only), `challenges_of(trader)`. Fee token: the native XLM SAC. Tests cover the full path from join to payout, caps, claim gaps and failures against the real venue and demo oracle. |
| `packages/contracts` | Typed TypeScript clients generated from the contract WASM (`pnpm gen:clients`); CI fails if they are out of date. Only the SDK imports them. |
| `packages/sdk` | `@orbitprop/sdk`: networks and deployments, keypair signers, `Venue` (reads, market, limit and stop orders, `setBrackets`, cancel, `setDelegate` / `revokeDelegate`, `advance` pinned to an already final tick), `PropChallenge` (products, `join`, `evaluate`, `progress`, `claim`, `release`), a SEP-40 `Oracle` reader, PnL and floor helpers with the core's rounding, wallets (Freighter, a guest key kept in the browser on test networks only, a browser session key for one-click trading), a typed event reader, exact token units. Contract errors are reported by variant name; a sent transaction with an unknown outcome is reported with its hash (`TxPendingError`) instead of being resent; refusals say why, and busy-RPC or stale-sequence refusals are retried; local keys are re-funded after a network reset. Unit tests offline; an end-to-end run on the local network joins, trades, delegates a session key that sets brackets and places and cancels a limit order, closes (the brackets go with the position) and reads the events back. |
| `apps/keeper` | Keeper v0, running on Fly.io for testnet (container image `apps/keeper/Dockerfile`): seeds every account from contract state at start (no dependence on event retention), then follows venue events, advances an account when a market order's first tick is final (always first) and sweeps accounts with open positions or conditional orders periodically, a capped number per pass; failing accounts back off. It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or `--once`). An end-to-end run shows the keeper filling an order the trader never advanced. |
| `apps/web` | Next.js app, hosted on Vercel for testnet and run locally against the local network: connect a wallet (Freighter, or a guest key that the friendbot funds, with no extension and no signing prompts; test networks only), list products from the chain, join, follow the challenge through its program's `evaluate` (stage, generic metrics, and buttons for the calls it offers: next stage, claim, record a failure), place market, limit and stop orders with an optional stop loss and take profit, edit or remove a position's stop loss / take profit, turn on one-click trading (a delegated key in the browser signs orders for about a day), see positions with live mark-to-market PnL, risk floors and room to the floor, close and cancel. Shows the on-chain cursor next to the in-memory view, so keeper lag is visible. Network and contract ids are read on the server from `config/` and `deployments/`. Freighter is wired but not yet tested in a browser. |
| Testnet deployment | `pnpm deploy:testnet` deploys the three contracts, adds the products, funds the payout vault from several friendbot keys and runs a smoke trade; addresses and WASM hashes are in `deployments/testnet.json`. The demo oracle on testnet plays a synthetic series. Clicked through on the hosted app with a guest key: join, BTC market order, filled at the next tick and written on chain by the hosted keeper. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate and the CPU budget test on the release WASM; TypeScript typecheck and tests; generated clients checked against the WASM. |

## NOT BUILT

| Part | Planned |
|---|---|
| `venue` extras | `advance_many` (batched advances for the keeper). |
| Live price source | Reflector adapter contract (SEP-40 `price` → `prices_range`, write-once archive) and a product priced by it; a real historical replay series for the demo product. |
| Program extras | Keeper calling `release` for halted challenges. |
| `mock-program` contract | Test-only second program. |
| MCP server | `apps/mcp` and a `demo:agent` script trading through a delegated key. |
| Web beyond the slice | Price chart with fills, a "verify it yourself" page, tested Freighter flow. |
| Keeper v1 | Batching, only accounts opened by the program, calling `release`. |
| Deployments | `pnpm demo`. |
| Verification | Release WASMs built and attested in CI, deployed from the same files; `SECURITY.md`. |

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

# TypeScript
pnpm i
pnpm gen:clients    # regenerate packages/contracts from the WASM
pnpm lint && pnpm test
pnpm e2e            # SDK and keeper end-to-end; needs the local network and pnpm deploy:local
pnpm keeper         # run the keeper against deployments/local.json
pnpm --filter @orbitprop/web dev   # web app on http://localhost:3100
```

The v1 design is kept for history in `legacy/`.

## License

MIT
