// Bring an account up to date: archive the price feed's newest ticks when
// the account is priced through the Reflector archive, then advance. Any
// key may do this; it only pays fees and changes timing, never outcomes.

import { reflectorAdapters, type Deployment, type Network } from "./net.js";
import { PriceArchive } from "./oracle.js";
import type { Signer } from "./signers.js";
import { Status, Venue } from "./venue.js";

export interface UpToDate {
  /** Feed ticks archived first. */
  archived: number;
  /** Account ticks written on chain. */
  ticks: number;
  fills: number;
  /** The account's status after that. */
  status?: Status;
  /** Still behind after `calls` advance calls. */
  more: boolean;
}

export async function bringUpToDate(
  network: Network,
  deployment: Deployment,
  signer: Signer,
  account: bigint,
  calls = 5,
): Promise<UpToDate> {
  const venue = new Venue(network, deployment.contracts.venue.id, signer);
  const adapters = reflectorAdapters(deployment);
  let archived = 0;
  if (adapters.length > 0) {
    const { oracle } = await venue.info(account);
    if (adapters.includes(oracle)) archived = await new PriceArchive(network, oracle, signer).catchUp(calls);
  }
  const out: UpToDate = { archived, ticks: 0, fills: 0, more: false };
  for (let i = 0; i < calls; i++) {
    const r = await venue.advance(account);
    if (!r) return { ...out, more: false };
    out.ticks += r.ticks;
    out.fills += r.fills;
    out.status = r.status;
    out.more = r.more;
    if (!r.more) break;
  }
  return out;
}
