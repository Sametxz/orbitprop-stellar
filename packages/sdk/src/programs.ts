import * as gen from "@orbitprop/contracts/prop-challenge";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, readPlain, requireSigner, write } from "./tx.js";

export type {
  Product,
  ProductEntry,
  Challenge,
  Vault,
  ContractEvent as PropChallengeEvent,
} from "@orbitprop/contracts/prop-challenge";

const NAME = "prop_challenge";

/** The prop-challenge program: products and join. */
export class PropChallenge {
  readonly client: gen.Client;

  constructor(
    network: Network,
    readonly contractId: string,
    readonly signer?: Signer,
  ) {
    this.client = new gen.Client({
      ...clientOptions(network),
      contractId,
      publicKey: signer?.address,
      signTransaction: signer?.signTransaction,
      signAuthEntry: signer?.signAuthEntry,
      errorTypes: gen.Error,
    });
  }

  products(): Promise<gen.ProductEntry[]> {
    return readPlain(this.client.products());
  }

  product(id: number): Promise<gen.ProductEntry> {
    return read(NAME, this.client.product({ id }));
  }

  challenge(account: bigint): Promise<gen.Challenge> {
    return read(NAME, this.client.challenge({ account }));
  }

  vault(): Promise<gen.Vault> {
    return readPlain(this.client.vault());
  }

  /** Pay the product's fee and get a venue account. Returns the account id. */
  join(product: number): Promise<bigint> {
    const trader = requireSigner(NAME, this.signer).address;
    return write(NAME, () => this.client.join({ trader, product }));
  }
}
