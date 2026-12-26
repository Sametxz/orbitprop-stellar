# OrdealProp — guide for coding agents

OrdealProp is a transparent prop-trading-challenge platform on Stellar/Soroban (testnet). Simulated positions are priced by a SEP-40 oracle; the rules and the price source are on-chain and verifiable.

## Source of truth
- The local design lives in `planning/TECH_ARCHITECTURE_V5.md`. It is gitignored and exists only on the developer's machine; read it before any structural change.
- `planning/` is **never** copied, quoted or summarized into tracked files (README, docs, code comments, commits). It contains internal notes.
- The v4.1 specs in `planning/specs/` are reference only for rule parameters. Where they conflict with v5, v5 wins.

## Architecture (short)
- `crates/ordeal-core`: pure `no_std` Rust; no soroban dependency. All math and the per-tick state machine: PnL, equity, margin, risk floor, order predicates, fill price, rounding. Rounding always goes against the trader.
- `contracts/venue`: product-agnostic trading core. Immutable, no admin. Owns accounts, orders (`place`, including brackets; `cancel`; queued intents), triggering (`advance`/`advance_many` tick cursor), positions, expiry of unused accounts (`idle_secs`), `view`/`summary`, `set_delegate`. Each manager's accounts have a row of ids of their own (`opened`). It never calls programs.
- `contracts/prop-challenge`: first program (products that never change, phases, vault, lifetime payout cap, claim, `release` of halted and expired challenges). It opens venue accounts as manager.
- `contracts/reflector-adapter`: admin-less SEP-40 view of a Reflector feed served only from its append-only archive; `record` is permissionless. It serves a price under the start of the window it averages, so no order gets a price made before it.
- `contracts/demo-oracle`: sealed SEP-40 replay series plus `prices_range`. Its series is public, so demo-oracle products keep their payout cap below their fee.
- `contracts/mock-program`: test-only second program (a competition, rlib, never deployed) that shows the venue is program-agnostic.
- Not built yet: `apps/cli`.
- `packages/sdk` is the only package that imports the generated clients (`packages/contracts`). `apps/web`, `apps/keeper` and `apps/mcp` depend only on the SDK.
- A price source is a contract that may be hostile: a contract function asks for its signature (`require_auth`) only after its last call to one.
- Core invariant: an account's state is a pure function of (trader intents with their ledger times) + (oracle series). Callers and keepers affect timing only, never outcomes. Property-test it.
- Second invariant: no order is picked by the price it gets (T9 in `crates/ordeal-core/src/engine.rs`, tested in `tests/blind_fills.rs`). A tick's price is an average that lags the market, so an order that fills at a price because of that price is a bargain. A reached stop fills at the next tick; margin never depends on the tick's price.

## Pinned toolchain
soroban-sdk 30.0.0 · stellar-cli 30.0.1 · target `wasm32v1-none` · `@stellar/stellar-sdk` 17.5.0 (`rpc` namespace; generate clients with `npx @stellar/stellar-sdk generate`, not the deprecated `stellar contract bindings typescript`) · Node 22 · pnpm workspaces + turbo · Next.js for `apps/web`. Do not import OpenZeppelin Stellar crates; they require soroban-sdk 28.

## Rules
- Release profile `overflow-checks = true`. Use checked arithmetic. No `panic!` with strings; use `#[contracterror]` enums, append-only.
- Events use `#[contractevent]`. Each contract has its own error enum.
- No secrets in the repo. Keys live in a gitignored `.ordeal/`; there are no `NEXT_PUBLIC_` secrets.
- Network IDs and contract addresses come from `config/` and `deployments/`, never hard-coded. No testnet reset is scheduled for 2026 (the 16 Dec reset was cancelled; checked 15 Dec 2026), so testnet deployments are durable; develop and run e2e on the local network (`stellar container start local`).
- Never claim something works without a test or a run that shows it. The README lists only what is built; everything else goes in a "NOT BUILT" table. Keep the README short: details go to `docs/` (`parts.md`, `testnet-runs.md`, `develop.md`).
- Commit small and often with clear messages (conventional commits). Every commit must build and pass `cargo test` / `pnpm test` for what it touches.
- At the end of every session, update `planning/PROGRESS.md` (local only, like the rest of `planning/`): done, decisions and why, blocked, next. Newest session first.

## Commands (keep this list current as they are added)
- `cargo test --workspace`, `cargo clippy --workspace -- -D warnings` (`ORDEAL_GAMES=<n> cargo test -p prop-challenge hostile_worlds` plays more of the hostile games than CI's 16, 4 s each; `ORDEAL_GAME=<seed>` one of them alone)
- `stellar contract build`, then `cargo test -p venue -p reflector-adapter -- --ignored` (what the heaviest calls use of the network's limits, CPU and memory among them, with the release WASMs: one full advance, a full batch, the Reflector adapter path)
- `stellar container start local`, `pnpm deploy:local` (deploys demo-oracle, venue and prop-challenge locally, adds `config/products.toml`, funds the vault, joins and trades, writes `deployments/local.json`); `pnpm deploy:testnet` does the same on testnet, writes the tracked `deployments/testnet.json` and takes the place of the deployment before (new venue, program and adapter; the old program is retired, its challenges stay on the old contracts, which our keeper and web app no longer serve); `-- --wasm-from-ci <run id>` deploys a CI run's release WASMs; `-- --program-only` replaces only prop-challenge (the venue stays; the Reflector adapter is replaced only when a product needs an asset it does not archive) and then retires the old program; with `-- --no-retire` (either way) the old one stays on sale until `-- --retire` is run; locally a new deployment takes the place of the one before only with `-- --replace`, as CI does; `-- --fund <n>` adds the USDC that n friendbot accounts buy to the vault)
- `pnpm demo` (testnet loop with a fresh friendbot key; prints Stellar Expert links), `pnpm showcase` (Sprint from join to a claimed payout on testnet with the time of each stage, ~10 min; `ORDEAL_NETWORK=local` runs it locally), `pnpm orders` (every kind of order made to happen on testnet, and all that the venue, the SDK's history and its verifier say compared with the rules written down a second time in `scripts/lib/rules.mjs`; a fresh key and two Sprints, 8 to 32 min), `pnpm crowd` (five traders at once on testnet: payouts, losses, a 10K with an agent's key, and the requests the contracts must refuse; 15 to 40 min; `ORDEAL_CROWD=A,C` runs only those; keys go to the gitignored `.ordeal/crowd-keys.txt`), `pnpm proofs` (cheat attempts put on chain as failed transactions; writes `deployments/testnet-proofs.json`, shown on `/verify`; the admin attempt needs the deployer key). Web, keeper and MCP use `ORDEAL_NETWORK`; without it, `local` if `deployments/local.json` exists, else `testnet` (MCP: testnet). Hosting: web on Vercel, project `ordealprop` (root `apps/web`, env `ORDEAL_NETWORK=testnet`, build in `apps/web/vercel.json`), deploy with `vercel deploy --prod` from the repository root (`.vercelignore` keeps keys and `planning/` out of the upload); keeper on Fly.io with `fly deploy . --config apps/keeper/fly.toml --dockerfile apps/keeper/Dockerfile` (secret `ORDEAL_KEEPER_SECRET`)
- `pnpm keep:events` (reads only: writes the events of venue and program on testnet to the tracked `deployments/testnet-events.json`, from which web and MCP take what the RPC has forgotten; each transaction is held against the hash of its result in the ledger. Public RPCs forget after a week, so run it at least weekly and before every publication, and commit the file)
- `cargo run -q -p ordeal-core --example accounts -- 80 > packages/sdk/test/accounts.jsonl` (random accounts played by the engine, on which the SDK's verifier is tested; run it when the engine changes, CI compares)
- `node scripts/stale-price.mjs [days]` (reads only: what a bot earns when orders fill at the last price on chain, which is why ours wait for one made after them; its figures are in SECURITY.md and the FAQ)
- `node scripts/odds.mjs [games]` (offline: what traders with no skill get on average from each plan, against its fee; its figures are in README, SECURITY.md and the FAQ)
- `pnpm gen:clients` (regenerates `packages/contracts/src` from the release WASM; commit the result, CI checks it)
- `pnpm e2e` (SDK, MCP, keeper and web end-to-end on the local network, one at a time; needs `pnpm deploy:local`; the web one drives the production build in the installed Edge or Chrome, alone: `pnpm --filter @ordealprop/web e2e` after `pnpm build`, or `e2e:testnet` for the same journey on testnet without Docker (~4 min), `e2e:wallets` or `e2e:wallets:testnet` for buying and trading with wallets played at the border where the real ones answer (~2 min); `ORDEAL_E2E_FULL=1` goes on to a claimed payout, ~10 min)
- `pnpm keeper` (keeper loop; env `ORDEAL_NETWORK`, `ORDEAL_KEEPER_SECRET`, `ORDEAL_POLL_MS`, `ORDEAL_SWEEP_SECS`, `ORDEAL_MAX_SWEEPS`; `--once` for one pass)
- `pnpm mcp` (MCP server over stdio; env `ORDEAL_NETWORK`, optional `ORDEAL_AGENT_SECRET_FILE` = a file with an account's delegate key, `ORDEAL_AGENT_MAX_NOTIONAL`), `pnpm demo:agent -- --account N` (scripted client trading through it)
- `pnpm --filter @ordealprop/web dev` (web on :3100; reads `deployments/<ORDEAL_NETWORK>.json` on the server)
- `pnpm i`, `pnpm lint` (typecheck every package), `pnpm test` (unit tests, including `scripts/lib`), `pnpm build`
