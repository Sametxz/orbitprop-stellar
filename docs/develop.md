# Develop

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
pnpm deploy:testnet # the same on testnet (friendbot-funded keys in .ordeal/); writes deployments/testnet.json and takes the place of the deployment before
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
pnpm --filter @ordealprop/web e2e:testnet   # the web journey on testnet, without Docker; after pnpm build
pnpm mcp            # MCP server over stdio (see apps/mcp/README.md)
pnpm keeper         # the keeper (local when deployments/local.json exists, else testnet)
pnpm --filter @ordealprop/web dev   # web app on http://localhost:3100
```

`ORDEAL_NETWORK` chooses the network for the web app, the keeper, the MCP
server and the scripts. Without it they use the local network if
`deployments/local.json` exists, and testnet otherwise. Keys the scripts
create stay in the gitignored `.ordeal/` folder.

`config/networks.json` lists two testnet RPCs: SDF's, then Ankr's. The web
server, keeper, MCP server and scripts use SDF's while it reports itself
healthy on the testnet passphrase, and Ankr's only when it does not. The
web server asks once a minute (a page keeps the RPC it loaded with), the
keeper after ten failed passes in a row, and the MCP server and scripts
when they start.

Two scripts only calculate:

```sh
node scripts/odds.mjs           # offline: what traders with no skill get from each plan, against its fee
node scripts/stale-price.mjs    # reads testnet and Binance: what a bot earns if orders fill at the last price on chain
```
