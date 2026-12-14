import { EventReader, OrbitError, Venue, type Deployment, type Network, type Signer } from "@orbitprop/sdk";
import { advanced, apply, due, failed, needsInfo, seed, type Tracks } from "./plan.js";

export interface KeeperOptions {
  sweepSecs: number;
  /** Most sweeps per pass (default 5). */
  maxSweeps?: number;
  /** First retry delay for a failing account, seconds (default 4; doubles, capped). */
  backoffSecs?: number;
  /** Concurrent reads while seeding (default 8). */
  seedConcurrency?: number;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Follows venue events and advances accounts when work is due. The keeper only
 * chooses when ticks are processed; the venue makes the outcome the same for
 * any timing, so a slow or missing keeper delays results but cannot change them.
 *
 * On start (and whenever its event cursor is lost) it seeds every account
 * from stored contract state and follows events from then on, so it does not
 * depend on how long the RPC keeps events, and a restart loses nothing.
 */
export class Keeper {
  readonly tracks: Tracks = new Map();
  private readonly reader: EventReader;
  private readonly venue: Venue;
  private cursor?: string;
  private now = 0;
  private readonly log: (entry: Record<string, unknown>) => void;

  constructor(
    network: Network,
    deployment: Deployment,
    signer: Signer,
    private readonly opts: KeeperOptions,
  ) {
    this.reader = new EventReader(network, deployment);
    this.venue = new Venue(network, deployment.contracts.venue.id, signer);
    this.log = opts.log ?? ((e) => console.log(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
  }

  /** Read every account's stored state, ids 1, 2, ... until one is missing. */
  async seedAll(): Promise<number> {
    const n = this.opts.seedConcurrency ?? 8;
    let next = 1n;
    let done = false;
    let seeded = 0;
    const worker = async () => {
      while (!done) {
        const id = next++;
        try {
          seed(this.tracks, id, await this.venue.state(id));
          seeded++;
        } catch (e) {
          if (e instanceof OrbitError && e.code === "AccountNotFound") done = true;
          else throw e;
        }
      }
    };
    await Promise.all(Array.from({ length: n }, worker));
    return seeded;
  }

  /** Read all new events (seeding first if there is no cursor). Returns how many were applied. */
  async catchUp(): Promise<number> {
    if (!this.cursor) {
      // Events from this ledger on are read after the seed; any overlap with
      // the seeded state is harmless because applying events is idempotent.
      const latest = await this.reader.server.getLatestLedger();
      const seeded = await this.seedAll();
      const page = await this.reader.read({ startLedger: latest.sequence }, 1);
      this.log({ seeded, fromLedger: latest.sequence });
      for (const e of page.events) apply(this.tracks, e);
      this.cursor = page.cursor;
      this.now = page.latestTime;
    }
    let applied = 0;
    for (;;) {
      let page;
      try {
        page = await this.reader.read({ cursor: this.cursor! });
      } catch (e) {
        // A cursor past the RPC's retention cannot be resumed: seed again next pass.
        this.cursor = undefined;
        throw e;
      }
      for (const e of page.events) apply(this.tracks, e);
      applied += page.events.length;
      this.cursor = page.cursor;
      this.now = page.latestTime;
      if (page.events.length === 0) return applied;
    }
  }

  /** One pass: catch up, read missing lags, advance what is due. */
  async tick(): Promise<{ events: number; advanced: number }> {
    const events = await this.catchUp();
    const backoff = this.opts.backoffSecs ?? 4;
    for (const account of needsInfo(this.tracks, this.now)) {
      const t = this.tracks.get(account)!;
      try {
        t.finalityLag = (await this.venue.info(account)).finality_lag;
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, step: "info", error: message(e) });
      }
    }
    let count = 0;
    for (const { account, reason } of due(this.tracks, {
      now: this.now,
      sweepSecs: this.opts.sweepSecs,
      maxSweeps: this.opts.maxSweeps ?? 5,
    })) {
      const t = this.tracks.get(account)!;
      try {
        const report = await this.venue.advance(account);
        advanced(t, this.now, report);
        if (report) {
          count++;
          this.log({ at: this.now, account, reason, ...report });
        }
      } catch (e) {
        failed(t, this.now, backoff);
        this.log({ at: this.now, account, reason, error: message(e), retryAt: t.retryAt });
      }
    }
    return { events, advanced: count };
  }
}

function message(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
