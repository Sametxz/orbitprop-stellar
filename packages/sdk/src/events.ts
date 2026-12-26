import { rpc, xdr } from "@stellar/stellar-sdk";
import * as programGen from "@ordealprop/contracts/prop-challenge";
import * as venueGen from "@ordealprop/contracts/venue";
import { clientOptions, rpcServer, type Deployment, type Network } from "./net.js";

export type OrdealEvent =
  | { source: "venue"; event: venueGen.ContractEvent; meta: EventMeta }
  | { source: "prop_challenge"; event: programGen.ContractEvent; meta: EventMeta };

export interface EventMeta {
  id: string;
  ledger: number;
  /** Unix seconds. */
  closedAt: number;
  txHash: string;
}

export interface EventPage {
  events: OrdealEvent[];
  /** Pass back as `cursor` to continue after this page. */
  cursor: string;
  latestLedger: number;
  /** Chain time: close time of the latest ledger, unix seconds. */
  latestTime: number;
  oldestLedger: number;
  /** Events the RPC returned, before decoding. 0 is not yet the end: see `isLastPage`. */
  raw: number;
}

/**
 * Whether a page is the end of what the RPC holds. One `getEvents` call
 * scans a limited number of ledgers (10,000 on the public RPCs), so an empty
 * page only means the end once its cursor has reached the latest ledger.
 */
export function isLastPage(page: Pick<EventPage, "raw" | "cursor" | "latestLedger">): boolean {
  return page.raw === 0 && ledgerOf(page.cursor) >= page.latestLedger;
}

/** Ledger of an event cursor ("<position>-<index>"; the position's high half is the ledger). */
export const ledgerOf = (cursor: string) => Number(BigInt(cursor.split("-")[0] || 0) >> 32n);

/**
 * Whether the RPC no longer holds the events after `cursor`, by its answer
 * `e`. A node that has not got that far yet answers in the same words, and
 * is worth asking again.
 */
export function cursorLost(e: unknown, cursor: string): boolean {
  const oldest = /ledger range: (\d+) - \d+/.exec(String((e as { message?: unknown } | undefined)?.message))?.[1];
  return oldest !== undefined && ledgerOf(cursor) < Number(oldest);
}

/** Reads and decodes venue and program events with the generated specs. */
export class EventReader {
  readonly server: rpc.Server;
  private readonly venue: venueGen.Client;
  private readonly program: programGen.Client;

  constructor(
    network: Network,
    readonly deployment: Deployment,
  ) {
    this.server = rpcServer(network);
    const opts = clientOptions(network);
    this.venue = new venueGen.Client({ ...opts, contractId: deployment.contracts.venue.id });
    this.program = new programGen.Client({ ...opts, contractId: deployment.contracts.prop_challenge.id });
  }

  /** One page, from `startLedger` or after `cursor`. */
  async read(
    from: { startLedger: number } | { cursor: string },
    limit = 200,
    filters: rpc.Api.EventFilter[] = this.defaultFilters(),
  ): Promise<EventPage> {
    const res = await this.server.getEvents(
      "cursor" in from ? { filters, cursor: from.cursor, limit } : { filters, startLedger: from.startLedger, limit },
    );
    return this.page(res);
  }

  /** Venue and program events. */
  private defaultFilters(): rpc.Api.EventFilter[] {
    return [
      {
        type: "contract",
        contractIds: [this.deployment.contracts.venue.id, this.deployment.contracts.prop_challenge.id],
      },
    ];
  }

  private page(res: rpc.Api.GetEventsResponse): EventPage {
    const events: OrdealEvent[] = [];
    for (const e of res.events) {
      if (e.inSuccessfulContractCall === false) continue;
      const decoded = this.decode(e.contractId?.contractId() ?? "", e.topic, e.value);
      if (!decoded) continue;
      const meta: EventMeta = {
        id: e.id,
        ledger: e.ledger,
        closedAt: Math.floor(Date.parse(e.ledgerClosedAt) / 1000),
        txHash: e.txHash,
      };
      events.push({ ...decoded, meta } as OrdealEvent);
    }
    return {
      events,
      cursor: res.cursor,
      latestLedger: res.latestLedger,
      latestTime: Number(res.latestLedgerCloseTime),
      oldestLedger: res.oldestLedger,
      raw: res.events.length,
    };
  }

  /** Decode one raw event of a known contract; `undefined` if unknown. */
  decode(
    contractId: string,
    topics: xdr.ScVal[],
    value: xdr.ScVal,
  ): Omit<OrdealEvent, "meta"> | undefined {
    if (contractId === this.deployment.contracts.venue.id) {
      const event = this.venue.parseEvent(topics, value);
      return event && { source: "venue", event };
    }
    if (contractId === this.deployment.contracts.prop_challenge.id) {
      const event = this.program.parseEvent(topics, value);
      return event && { source: "prop_challenge", event };
    }
    return undefined;
  }
}

