import * as gen from "@orbitprop/contracts/prop-challenge";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, readPlain, requireSigner, write, type ContractRef } from "./tx.js";

export type {
  Product,
  ProductEntry,
  Challenge,
  Vault,
  ContractEvent as PropChallengeEvent,
} from "@orbitprop/contracts/prop-challenge";

const C: ContractRef = { name: "prop_challenge", errors: gen.Error };

/** The prop-challenge program: products and join. Reads need no signer. */
export class PropChallenge {
  readonly client: gen.Client;
  private readonly reader: gen.Client;

  constructor(
    network: Network,
    readonly contractId: string,
    readonly signer?: Signer,
  ) {
    const base = { ...clientOptions(network), contractId, errorTypes: gen.Error };
    this.reader = new gen.Client(base);
    this.client = signer
      ? new gen.Client({
          ...base,
          publicKey: signer.address,
          signTransaction: signer.signTransaction,
          signAuthEntry: signer.signAuthEntry,
        })
      : this.reader;
  }

  products(): Promise<gen.ProductEntry[]> {
    return readPlain(this.reader.products());
  }

  product(id: number): Promise<gen.ProductEntry> {
    return read(C, this.reader.product({ id }));
  }

  challenge(account: bigint): Promise<gen.Challenge> {
    return read(C, this.reader.challenge({ account }));
  }

  /** Venue accounts a trader has joined, oldest first. */
  challengesOf(trader: string): Promise<bigint[]> {
    return readPlain(this.reader.challenges_of({ trader }));
  }

  vault(): Promise<gen.Vault> {
    return readPlain(this.reader.vault());
  }

  /** Pay the product's fee and get a venue account. Returns the account id. */
  join(product: number): Promise<bigint> {
    const trader = requireSigner(C.name, this.signer).address;
    return write(C, () => this.client.join({ trader, product }));
  }
}
