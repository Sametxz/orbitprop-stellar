import * as gen from "@orbitprop/contracts/demo-oracle";
import * as adapter from "@orbitprop/contracts/reflector-adapter";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, readPlain, requireSigner, write, type ContractRef } from "./tx.js";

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

const A: ContractRef = { name: "reflector_adapter", errors: adapter.Error };

/**
 * The reflector-adapter contract: a SEP-40 view of a Reflector feed (read it
 * with {@link Oracle}) plus its write-once archive. Anyone may archive a
 * tick; the keeper does so every tick, so prices outlive Reflector's ~1 day
 * of history.
 */
export class PriceArchive {
  private readonly reader: adapter.Client;
  private readonly client: adapter.Client;

  constructor(
    network: Network,
    readonly contractId: string,
    readonly signer?: Signer,
  ) {
    const base = { ...clientOptions(network), contractId, errorTypes: adapter.Error };
    this.reader = new adapter.Client(base);
    this.client = signer
      ? new adapter.Client({
          ...base,
          publicKey: signer.address,
          signTransaction: signer.signTransaction,
          signAuthEntry: signer.signAuthEntry,
        })
      : this.reader;
  }

  async resolution(): Promise<bigint> {
    return BigInt(await readPlain(this.reader.resolution()));
  }

  /** The feed the adapter wraps. */
  source(): Promise<string> {
    return readPlain(this.reader.source());
  }

  /**
   * Archive tick `t` for each asset the feed has a price for and that is not
   * archived yet. Simulates first and sends nothing if there is nothing new.
   * Returns how many prices were archived.
   */
  async record(assets: gen.Asset[], t: bigint): Promise<number> {
    requireSigner(A.name, this.signer);
    const n = await read(A, this.reader.record({ assets, t }));
    if (n === 0) return 0;
    return write(A, () => this.client.record({ assets, t }));
  }
}
