import * as gen from "@orbitprop/contracts/venue";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, requireSigner, write, type ContractRef } from "./tx.js";

export { Side, Status, CancelReason, Breach } from "@orbitprop/contracts/venue";
export type {
  AccountInfo,
  AccountState,
  AccountView,
  AccountSummary,
  AdvanceReport,
  OrderData,
  PositionData,
  OrderReq,
  IntentReq,
  IntentData,
  Placement,
  ContractEvent as VenueEvent,
} from "@orbitprop/contracts/venue";

/** `until` that means "as far as is final now". */
export const U64_MAX = 18_446_744_073_709_551_615n;

const C: ContractRef = { name: "venue", errors: gen.Error };

/** Result of placing an order. */
export interface Placed {
  /** The order id; 0 while the order is queued (see `order_placed`). */
  order: number;
  /** First tick at which the order can fill. */
  activeFrom: bigint;
  /** The account was behind; a later advance applies the order. */
  queued: boolean;
}

/**
 * The trading core. Reads simulate without a source account, so they work
 * for any signer (funded or not) and without one; writes sign as `signer`.
 */
export class Venue {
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

  info(account: bigint): Promise<gen.AccountInfo> {
    return read(C, this.reader.info({ account }));
  }

  /** The account advanced in memory to the last final tick. Writes nothing. */
  view(account: bigint): Promise<gen.AccountView> {
    return read(C, this.reader.view({ account }));
  }

  /** `view` reduced to a few numbers. Writes nothing. */
  summary(account: bigint): Promise<gen.AccountSummary> {
    return read(C, this.reader.summary({ account }));
  }

  /** Stored state, not advanced. */
  state(account: bigint): Promise<gen.AccountState> {
    return read(C, this.reader.state({ account }));
  }

  /**
   * Open a position at market. Fills at the first final tick after now. If
   * the account is far behind, the order is queued and applied, with the same
   * result, by a later advance.
   */
  openMarket(account: bigint, o: { market: number; side: gen.Side; notional: bigint }): Promise<Placed> {
    return this.place(account, { tag: "Open", values: [o] });
  }

  /** Close a position at market. */
  closeMarket(account: bigint, position: number): Promise<Placed> {
    return this.place(account, { tag: "Close", values: [position] });
  }

  /** Cancel an order from the next tick on. Returns true if the cancel was queued. */
  cancel(account: bigint, order: number): Promise<boolean> {
    const owner = requireSigner(C.name, this.signer).address;
    return write(C, () => this.client.cancel({ owner, account, order }));
  }

  private async place(account: bigint, req: gen.OrderReq): Promise<Placed> {
    const owner = requireSigner(C.name, this.signer).address;
    const p = await write(C, () => this.client.place({ owner, account, req }));
    return { order: p.order, activeFrom: p.active_from, queued: p.queued };
  }

  /**
   * Process final ticks up to `until` (permissionless; the signer only pays
   * the fee). Returns `undefined` without sending anything when there is
   * nothing to process yet.
   *
   * The call is first simulated as far as is final now; the transaction is
   * then pinned to the tick that simulation reached. That tick is already
   * final, so the outcome is the same whenever the transaction lands.
   */
  async advance(account: bigint, until: bigint = U64_MAX): Promise<gen.AdvanceReport | undefined> {
    requireSigner(C.name, this.signer);
    const [probe, stored] = await Promise.all([
      read(C, this.reader.advance({ account, until })),
      this.state(account),
    ]);
    const progress =
      probe.cursor > stored.cursor || probe.fills > 0 || (probe.halted && stored.status !== gen.Status.Halted);
    if (!progress) return undefined;
    return write(C, () => this.client.advance({ account, until: probe.cursor }));
  }
}
