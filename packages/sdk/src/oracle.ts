import * as gen from "@orbitprop/contracts/demo-oracle";
import { clientOptions, type Network } from "./net.js";
import { readPlain } from "./tx.js";

export type { Asset, PriceData } from "@orbitprop/contracts/demo-oracle";

/**
 * Reads a SEP-40 price feed. Uses only standard SEP-40 functions (`price`,
 * `decimals`, `resolution`), so it works for the demo oracle and Reflector.
 */
export class Oracle {
  readonly client: gen.Client;

  constructor(
    network: Network,
    readonly contractId: string,
  ) {
    this.client = new gen.Client({ ...clientOptions(network), contractId });
  }

  /** Price at tick `timestamp`, or `undefined` if the feed has none. */
  async priceAt(asset: gen.Asset, timestamp: bigint): Promise<bigint | undefined> {
    const p = await readPlain(this.client.price({ asset, timestamp }));
    return p?.price;
  }

  decimals(): Promise<number> {
    return readPlain(this.client.decimals());
  }

  async resolution(): Promise<bigint> {
    return BigInt(await readPlain(this.client.resolution()));
  }
}
