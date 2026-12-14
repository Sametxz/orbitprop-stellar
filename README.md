# OrbitProp

A transparent prop-trading-challenge platform on Stellar/Soroban (testnet).
Simulated positions are priced by a SEP-40 oracle; the rules and the price
source are on-chain and verifiable.

> Status: early development (hackathon). This README lists only what is built.
> Everything else is in the NOT BUILT table below.

## Built

| Part | What it is |
|---|---|
| `crates/orbit-core` | Pure `no_std` Rust (no soroban): checked fixed-point helpers, PnL, equity, fill fee, initial margin, risk floor (trailing lock, daily roll, breach test), and the per-tick account engine (market orders, tick cursor, halt on breach). Rounding always goes against the trader. Property tests check path independence (keeper timing never changes outcomes), idempotency, balance conservation and that intents only affect future ticks. |
| `contracts/venue` | Trading core contract, no admin and no upgrade: `open_account`, `place`, `cancel`, permissionless `advance` (bounded per call), `view`. Market orders only for now. Integration tests run against the real demo oracle. |
| `contracts/demo-oracle` | Sealed SEP-40 replay oracle: `base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`, `last_timestamp`, plus `prices_range`. The admin loads the series in chunks into a running hash chain; `seal()` removes the admin for good. |
| CI | GitHub Actions: Rust fmt, clippy (`-D warnings`), tests, wasm builds with a 128 KiB size gate; TypeScript lint and test once packages exist. |

## NOT BUILT

| Part | Planned |
|---|---|
| `venue` order types | Limit, stop, SL/TP brackets; `set_delegate`; `preview_*`; `advance_many`; recent-fills ring. |
| `prop-challenge` contract | First program: products, phases, vault, claim. |
| `mock-program` contract | Test-only second program. |
| SDK, keeper, web, MCP server, CLI | `packages/*`, `apps/*`. |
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
pnpm deploy:local   # writes deployments/local.json
```

The v1 design is kept for history in `legacy/`.

## License

MIT
