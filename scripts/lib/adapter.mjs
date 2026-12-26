// How a reflector-adapter is deployed.
//
// Its constructor calls the price feed, a contract of somebody else's that its
// operators can change. Whatever that call asks for is authorised under the
// signature of the deployment itself, so a feed could ask the deploying key for
// anything: the admin's withdrawal from a vault, a token transfer, a product.
// The adapter has no admin and nothing depends on who deployed it, so a new key
// with nothing but friendbot XLM deploys it.

const OWN_KEY = /^ordeal-[a-z]+-adapter-\d+$/;

/** A new key's name for deploying one adapter on `network`. */
export function adapterKey(network, now = Date.now()) {
  return `ordeal-${network}-adapter-${now}`;
}

/** `stellar` arguments that deploy an adapter over `feed` for `assets`, signed by `key`. */
export function adapterDeployArgs({ wasm, key, feed, assets }) {
  if (!OWN_KEY.test(key)) throw new Error(`a reflector-adapter is deployed by a key of its own (adapterKey), not by ${key}`);
  return [
    "contract", "deploy", "--wasm", wasm, "--source", key, "--",
    "--source", feed,
    "--assets", JSON.stringify(assets.map((sym) => ({ Other: sym }))),
  ];
}
