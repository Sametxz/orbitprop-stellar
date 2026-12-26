import * as gen from "@ordealprop/contracts/prop-challenge";
import { transfer } from "./covers.js";
import { withSpareAccounts } from "./footprint.js";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, readAt, readByName, readPlain, requireSigner, write, type At, type ContractRef } from "./tx.js";

export { Stage, Unit } from "@ordealprop/contracts/prop-challenge";
export type {
  Product,
  ProductEntry,
  Rules,
  Challenge,
  Vault,
  Evaluation,
  Metric,
  ContractEvent as PropChallengeEvent,
} from "@ordealprop/contracts/prop-challenge";

/** Calls a challenge's `evaluate` can offer as available now. */
export type ChallengeAction = "progress" | "claim" | "release" | "advance";

/** A challenge that has ended: below a loss limit, or because its trader did nothing for too long. */
export const isOver = (stage: gen.Stage): boolean => stage === gen.Stage.Failed || stage === gen.Stage.Expired;

const C: ContractRef = { name: "prop_challenge", errors: gen.Error };

/**
 * A challenge as a program stored it, read by field name. Programs from before
 * every phase had its own account store no `phase2`.
 */
export const challengeFrom = (stored: object): gen.Challenge => ({ phase2: 0n, ...stored }) as gen.Challenge;

/**
 * The prop-challenge program: products, join, phases and payouts. Reads need
 * no signer. A challenge's id is the venue account opened at join; the one it
 * runs on now is `challenge(id).account`.
 */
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

  async challenge(id: bigint): Promise<gen.Challenge> {
    return challengeFrom(await readByName(C, this.reader.challenge({ id })));
  }

  /** Where a challenge stands, as generic metrics, and what can be done now. */
  evaluate(id: bigint): Promise<gen.Evaluation> {
    return read(C, this.reader.evaluate({ challenge: id }));
  }

  /** {@link evaluate}, and the ledger it was computed at. */
  evaluateAt(id: bigint): Promise<At<gen.Evaluation>> {
    return readAt(C, this.reader.evaluate({ challenge: id }));
  }

  /** Challenges a trader has joined, oldest first. */
  challengesOf(trader: string): Promise<bigint[]> {
    return readPlain(this.reader.challenges_of({ trader }));
  }

  vault(): Promise<gen.Vault> {
    return readPlain(this.reader.vault());
  }

  /**
   * Pay the product's fee and get a venue account. Returns the challenge id.
   * `price` is what the buyer agreed to: nothing is signed if the contract
   * asks for another amount or another token.
   */
  join(product: number, price: { fee: bigint; token: string }): Promise<bigint> {
    const signer = requireSigner(C.name, this.signer);
    return write(C, signer, () => this.client.join({ trader: signer.address, product }), {
      adjust: withSpareAccounts,
      covers: [transfer(price.token, signer.address, this.contractId, price.fee)],
      once: true,
    });
  }

  /**
   * Move to the next stage (phase 2, then funded), on a new account. Needs a
   * flat account at its target. Returns the stage after; `Failed` or
   * `Expired` if the account had ended.
   */
  progress(id: bigint): Promise<gen.Stage> {
    const signer = requireSigner(C.name, this.signer);
    return write(C, signer, () => this.client.progress({ trader: signer.address, challenge: id }), { adjust: withSpareAccounts });
  }

  /** Claim the trader's share of funded profit. Returns the amount paid. */
  claim(id: bigint): Promise<bigint> {
    const signer = requireSigner(C.name, this.signer);
    return write(C, signer, () => this.client.claim({ trader: signer.address, challenge: id }));
  }

  /** Add to the vault, which backs the rewards of plans still to be sold. Anyone may; only the admin can take free money out. */
  async fundVault(amount: bigint, token: string): Promise<void> {
    const signer = requireSigner(C.name, this.signer);
    await write(C, signer, () => this.client.fund_vault({ from: signer.address, amount }), { covers: [transfer(token, signer.address, this.contractId, amount)], once: true });
  }

  /**
   * Record that a challenge's account has halted or expired, which frees its
   * reserve up to a payout that is due. Anyone may. Returns the stage after,
   * or undefined, without sending anything, if there is nothing to record.
   */
  async release(id: bigint): Promise<gen.Stage | undefined> {
    const signer = requireSigner(C.name, this.signer);
    const offered: ChallengeAction = "release";
    if (!(await this.evaluate(id)).actions.includes(offered)) return undefined;
    return write(C, signer, () => this.client.release({ challenge: id }));
  }
}
