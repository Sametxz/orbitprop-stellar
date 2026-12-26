import "server-only";
import { EventReader, eventsOf, isLastPage, type Deployment, type Network, type OrdealEvent } from "@ordealprop/sdk";
import { loadEvents } from "@ordealprop/sdk/node";

/** Every event of the venue and the program since they were deployed. */
export interface AllEvents {
  /** Oldest first. */
  events: OrdealEvent[];
  /** False when some ledgers are in neither the kept file nor the RPC: totals built from them would be wrong. */
  complete: boolean;
  /** The latest ledger read, and its close time in unix seconds. */
  ledger: number;
  time: number;
}

/** A read is reused this long; after it only what is new is asked for. */
const FRESH_MS = 20_000;
/** Pages read per request at most; the rest is read by the next. */
const PAGES = 60;

interface State extends AllEvents {
  key: string;
  start: number;
  cursor?: string;
  at: number;
  pending?: Promise<AllEvents>;
}
let state: State | undefined;

/**
 * Those the public RPCs have forgotten come from deployments/<network>-events.json
 * (`pnpm keep:events`); the rest from the RPC, page by page, kept in this
 * server instance so that a later request asks only for the new ones.
 */
export function readAllEvents(network: Network, deployment: Deployment): Promise<AllEvents> {
  const key = `${network.name}:${deployment.contracts.venue.id}:${deployment.contracts.prop_challenge.id}`;
  if (!state || state.key !== key) {
    const reader = new EventReader(network, deployment);
    const kept = loadEvents(network, deployment);
    state = {
      key,
      events: kept ? kept.transactions.flatMap((t) => eventsOf(reader, t)) : [],
      start: kept ? kept.to + 1 : Math.max(deployment.startLedger ?? 1, 1),
      complete: true,
      ledger: kept?.to ?? 0,
      time: kept?.transactions.at(-1)?.closedAt ?? 0,
      at: 0,
    };
  }
  const s = state;
  if (Date.now() - s.at < FRESH_MS) return Promise.resolve(view(s));
  s.pending ??= more(network, deployment, s)
    .then(() => {
      s.at = Date.now();
      return view(s);
    })
    .catch((e) => {
      // With something read already, a failing RPC shows that and is asked again next time.
      if (s.events.length > 0) return view(s);
      throw e;
    })
    .finally(() => (s.pending = undefined));
  return s.pending;
}

const view = (s: State): AllEvents => ({ events: s.events, complete: s.complete, ledger: s.ledger, time: s.time });

async function more(network: Network, deployment: Deployment, s: State): Promise<void> {
  const reader = new EventReader(network, deployment);
  for (let i = 0; i < PAGES; i++) {
    let page;
    try {
      page = await reader.read(s.cursor ? { cursor: s.cursor } : { startLedger: s.start }, 1_000);
    } catch (e) {
      // Older than the RPC holds: some ledgers are then missing for good.
      const m = /ledger range: (\d+) - (\d+)/.exec(String((e as Error).message));
      if (s.cursor || !m || Number(m[1]) <= s.start) throw e;
      s.start = Number(m[1]);
      s.complete = false;
      continue;
    }
    const stuck = page.raw === 0 && page.cursor === s.cursor;
    s.events = [...s.events, ...page.events];
    s.cursor = page.cursor;
    s.ledger = page.latestLedger;
    s.time = page.latestTime;
    if (stuck || isLastPage(page)) return;
  }
}
