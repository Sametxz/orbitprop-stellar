# Deployments

`<network>.json` records the contract addresses and wasm hashes of one
deployment. Apps read addresses from here, never from code.

`local.json` is written by `pnpm deploy:local` and is not tracked (the local
network is recreated often). `testnet.json` is written by `pnpm deploy:testnet`
and is tracked: the hosted web app and keeper read it.
