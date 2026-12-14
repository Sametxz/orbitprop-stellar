# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: early development (hackathon). This README lists only what is built.
> Everything else is in the NOT BUILT table below.

## Built

| Part | What it is |
|---|---|
| `crates/orbit-core` | Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity, fill fee, initial margin, risk floor (trailing lock, daily roll, breach test), and the per-tick account engine (market orders, tick cursor, halt on breach). Rounding always goes against the trader. Values are bounded (start, notional, usable prices), so no tick can fail on trader input or oracle data; the margin check covers the fill fee. Intents made while an account is behind wait in a small queue and apply at exactly the state the trader could see. Property tests over random configs (resolutions crossing midnight, leverage 1–100, extreme prices and notionals) check path independence (keeper timing and how far a trader call advanced never change outcomes, including with an oracle that publishes late), that advance never fails and stays in its event budget, that the event history explains the balance, that equity covers margin after every open, idempotency, and that intents only affect future ticks; a coverage test checks the generators reach daily and trailing halts, day rolls and queued intents. |
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place`, `cancel`, permissionless `advance` (bounded per call), `view`. A trader call on an account too far behind for one call queues its intent (`intent_queued`) instead of failing; a later advance applies it with the same result. Ticks are processed only once final (`tick + finality_lag <= now`, lag set per account at opening), so an early call can never skip a not-yet-published price. Market orders only for now. Integration tests run against the real demo oracle. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| `contracts/prop-challenge` | First program, v0: challenge products stored as data (markets, risk limits, fee; frozen once sold) and `join`, which takes the fee into the vault and opens a venue account for the trader; `challenges_of(trader)` lists a trader's accounts. Fee token: the native XLM SAC. |
| `packages/contracts` | Typed TypeScript clients generated from the contract WASM (`pnpm gen:clients`); CI fails if they are out of date. Only the SDK imports them. |
| `packages/sdk` | `@orbitprop/sdk`: networks and deployments, keypair signers, `Venue` (reads, market orders, cancel, `advance` pinned to an already final tick), `PropChallenge` (products, `join`), a SEP-40 `Oracle` reader, PnL and floor helpers with the core's rounding, wallets (Freighter, local dev wallet), a typed event reader, exact token units. Contract errors are reported by variant name; a sent transaction with an unknown outcome is reported with its hash (`TxPendingError`) instead of being resent; local keys are re-funded after a network reset. Unit tests offline; an end-to-end run on the local network joins, trades and reads the events back. |
| `apps/keeper` | Keeper v0: seeds every account from contract state at start (no dependence on event retention), then follows venue events, advances an account when an order's first tick is final (always first) and sweeps accounts with open positions periodically, a capped number per pass; failing accounts back off. It only chooses timing; outcomes do not depend on it. `pnpm keeper` (or `--once`). An end-to-end run shows the keeper filling an order the trader never advanced. |
| `apps/web` | Next.js app, vertical slice on the local network: connect a wallet (Freighter, or a local-only dev wallet), list products from the chain, join, place market orders, see positions with live mark-to-market PnL, risk floors and room to the floor, close and cancel. Shows the on-chain cursor next to the in-memory view, so keeper lag is visible. Network and contract ids are read on the server from `config/` and `deployments/`. Freighter is wired but not yet tested in a browser. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate; TypeScript typecheck and tests; generated clients checked against the WASM. |

## NOT BUILT

| Part | Planned |
|---|---|
| `venue` order types | Limit, stop, SL/TP brackets; `set_delegate`; `preview_*`; `advance_many`; recent-fills ring. |
| `prop-challenge` v1 | Phases, evaluation metrics, payout reserve and claim. |
| `mock-program` contract | Test-only second program. |
| MCP server, CLI | `apps/mcp`, `apps/cli`. |
| Web beyond the slice | Challenge phases and results, history and charts, testnet deployment, tested Freighter flow. |
| Keeper v1 | Batching, fee budget, metrics. |
| Deployments | Testnet deployment, `pnpm demo`, real replay series (`data/replay-series.json`). Local deploys use a synthetic series. |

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
