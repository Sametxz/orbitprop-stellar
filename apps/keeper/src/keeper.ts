import { EventReader, Venue, type Deployment, type Network, type Signer } from "@orbitprop/sdk";
import { apply, due, needsInfo, type Tracks } from "./plan.js";

export interface KeeperOptions {
  sweepSecs: number;
  /** Most sweeps per pass (default 5). */
  maxSweeps?: number;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Follows venue events and advances accounts when work is due. The keeper only
 * chooses when ticks are processed; the venue makes the outcome the same for
 * any timing, so a slow or missing keeper delays results but cannot change them.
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
    private readonly deployment: Deployment,
    signer: Signer,
    private readonly opts: KeeperOptions,
  ) {
    this.reader = new EventReader(network, deployment);
    this.venue = new Venue(network, deployment.contracts.venue.id, signer);
    this.log = opts.log ?? ((e) => console.log(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
  }

  /** Read all new events. Returns how many were applied. */
  async catchUp(): Promise<number> {
    let applied = 0;
    for (;;) {
      let page;
      if (this.cursor) {
        page = await this.reader.read({ cursor: this.cursor });
      } else {
        const latest = await this.reader.server.getLatestLedger();
        // Start at the deployment, or as far back as the RPC still keeps events.
        const probe = await this.reader.read({ startLedger: latest.sequence }, 1);
        const start = Math.max(this.deployment.startLedger ?? probe.oldestLedger, probe.oldestLedger);
        page = await this.reader.read({ startLedger: start });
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
    for (const account of needsInfo(this.tracks)) {
      const info = await this.venue.info(account);
      this.tracks.get(account)!.finalityLag = info.finality_lag;
    }
    let advanced = 0;
    for (const { account, reason } of due(this.tracks, {
      now: this.now,
      sweepSecs: this.opts.sweepSecs,
      maxSweeps: this.opts.maxSweeps ?? 5,
    })) {
      try {
        const report = await this.venue.advance(account);
        this.tracks.get(account)!.lastAdvance = this.now;
        if (report) {
          advanced++;
          this.log({ at: this.now, account, reason, ...report });
        }
      } catch (e) {
        this.log({ at: this.now, account, reason, error: String((e as Error).message ?? e) });
      }
    }
    return { events, advanced };
  }
}
