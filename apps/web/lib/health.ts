import "server-only";
import { readHealth } from "@ordealprop/sdk";
import { readPlans } from "./chain";
import { liveConfig } from "./config";
import { Shared } from "./shared";
import { asOf, largestOf, statusOf, type SiteStatus } from "./status";

/** However many pages ask, the chain is read three times a minute. */
const shared = new Shared(20_000);

/** How the archive, the keeper, the vault and the network are doing; nothing if that could never be read. */
export async function siteStatus(): Promise<SiteStatus | undefined> {
  const { network, deployment } = await liveConfig();
  try {
    const status = await shared.get(deployment.contracts.prop_challenge.id, async () => {
      const plans = await readPlans(network, deployment);
      return statusOf(await readHealth(network, deployment, largestOf(plans)), plans);
    });
    return asOf(status, Date.now() / 1000);
  } catch {
    return undefined;
  }
}
