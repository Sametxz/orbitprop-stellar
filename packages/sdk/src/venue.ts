import * as gen from "@orbitprop/contracts/venue";
import { clientOptions, type Network } from "./net.js";
import type { Signer } from "./signers.js";
import { read, requireSigner, write } from "./tx.js";

export { Side, Status, CancelReason, Breach } from "@orbitprop/contracts/venue";
export type {
  AccountInfo,
  AccountState,
  AccountView,
  AdvanceReport,
  OrderData,
  PositionData,
  OrderReq,
  ContractEvent as VenueEvent,
} from "@orbitprop/contracts/venue";

/** `until` that means "as far as is final now". */
export const U64_MAX = 18_446_744_073_709_551_615n;

const NAME = "venue";

/** The trading core. Reads need no signer; writes sign as `signer`. */
export class Venue {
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

  info(account: bigint): Promise<gen.AccountInfo> {
    return read(NAME, this.client.info({ account }));
  }

  /** The account advanced in memory to the last final tick. Writes nothing. */
  view(account: bigint): Promise<gen.AccountView> {
    return read(NAME, this.client.view({ account }));
  }

  /** Stored state, not advanced. */
  state(account: bigint): Promise<gen.AccountState> {
    return read(NAME, this.client.state({ account }));
  }

  /** Open a position at market. Fills at the first final tick after now. */
  async openMarket(
    account: bigint,
    o: { market: number; side: gen.Side; notional: bigint },
  ): Promise<{ order: number; activeFrom: bigint }> {
    const owner = requireSigner(NAME, this.signer).address;
    const req: gen.OrderReq = { tag: "Open", values: [o] };
    const [order, activeFrom] = await write(NAME, () => this.client.place({ owner, account, req }));
    return { order, activeFrom };
  }

  /** Close a position at market. */
  async closeMarket(account: bigint, position: number): Promise<{ order: number; activeFrom: bigint }> {
    const owner = requireSigner(NAME, this.signer).address;
    const req: gen.OrderReq = { tag: "Close", values: [position] };
    const [order, activeFrom] = await write(NAME, () => this.client.place({ owner, account, req }));
    return { order, activeFrom };
  }

  cancel(account: bigint, order: number): Promise<null> {
    const owner = requireSigner(NAME, this.signer).address;
    return write(NAME, () => this.client.cancel({ owner, account, order }));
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
    requireSigner(NAME, this.signer);
    const [probe, stored] = await Promise.all([
      read(NAME, this.client.advance({ account, until })),
      this.state(account),
    ]);
    if (probe.cursor <= stored.cursor && probe.fills === 0 && !probe.halted) return undefined;
    return write(NAME, () => this.client.advance({ account, until: probe.cursor }));
  }
}
